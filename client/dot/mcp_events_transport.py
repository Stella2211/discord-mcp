"""Signed MCP Events delivery with DNS pinning on the Discord connector host."""

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import socket
import time
from urllib.parse import urlsplit

import aiohttp
from aiohttp.abc import AbstractResolver
from aiohttp.resolver import ResolveResult

MAX_CALLBACK_RESPONSE = 4096
MAX_EVENT_BYTES = 256 * 1024
DNS_NAME = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}")

class CallbackRejected(ValueError):
    """A URL whose outbound connection is outside the permitted scope."""


def checked_callback(url: str, allowed_hosts: frozenset[str]) -> str:
    # Do not let the connector's native IP fast path bypass resolution checks.
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        if (
            len(url) > 2048 or any(ord(char) <= 32 or ord(char) >= 127 for char in url)
            or parsed.scheme != "https" or parsed.port not in (None, 443)
            or parsed.username is not None or parsed.password is not None
            or parsed.fragment or not host or not DNS_NAME.fullmatch(host)
            or host not in allowed_hosts or parsed.netloc not in (host, f"{host}:443")
        ):
            raise CallbackRejected("MCP event callback is not an approved HTTPS host")
    except (ValueError, TypeError) as error:
        raise CallbackRejected("MCP event callback is not an approved HTTPS host") from error
    return host


def public_address(raw: str) -> bool:
    address = ipaddress.ip_address(raw)
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return public_address(str(address.ipv4_mapped))
    return (
        address.is_global and not address.is_multicast and not address.is_reserved
        and not address.is_unspecified and not address.is_link_local
    )


class PublicPinnedResolver(AbstractResolver):
    """Validate every address and hand the actual IPs, not a new hostname, to TCPConnector."""

    def __init__(self, allowed_hosts: frozenset[str]):
        self.allowed_hosts = allowed_hosts

    async def resolve(self, host: str, port: int = 0, family: socket.AddressFamily = socket.AF_INET) -> list[ResolveResult]:
        if host not in self.allowed_hosts or port != 443 or not DNS_NAME.fullmatch(host):
            raise CallbackRejected("Unapproved MCP callback host")
        answers = await asyncio.get_running_loop().getaddrinfo(
            host, port, family=family, type=socket.SOCK_STREAM
        )
        if not answers or any(not public_address(sockaddr[0]) for _, _, _, _, sockaddr in answers):
            raise CallbackRejected("MCP callback DNS did not resolve exclusively to public IPs")
        return [
            ResolveResult(hostname=host, host=sockaddr[0], port=port, family=af, proto=proto, flags=socket.AI_NUMERICHOST)
            for af, _, proto, _, sockaddr in answers
        ]

    async def close(self) -> None:
        pass


def signed_body(subscription_id: str, event_id: str, secret: str, payload: dict, now: int | None = None):
    if not secret.startswith("whsec_"):
        raise CallbackRejected("Invalid MCP webhook secret")
    key = base64.b64decode(secret[6:], validate=True)
    if not 24 <= len(key) <= 64:
        raise CallbackRejected("Invalid MCP webhook secret")
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(body) > MAX_EVENT_BYTES:
        raise CallbackRejected("MCP event payload exceeds size limit")
    signed_at = str(int(time.time()) if now is None else now)
    message = f"{event_id}.{signed_at}.".encode("ascii") + body
    signature = base64.b64encode(hmac.digest(key, message, hashlib.sha256)).decode("ascii")
    return body, {
        "Content-Type": "application/json",
        "webhook-id": event_id,
        "webhook-timestamp": signed_at,
        "webhook-signature": f"v1,{signature}",
        "X-MCP-Subscription-Id": subscription_id,
    }


class CallbackTransport:
    """Use this session exclusively for validated MCP callback traffic."""

    def __init__(self, allowed_hosts: frozenset[str]):
        self.allowed_hosts = allowed_hosts
        resolver = PublicPinnedResolver(allowed_hosts)
        self.session = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=5),
            connector=aiohttp.TCPConnector(
                resolver=resolver, use_dns_cache=False, force_close=True, family=socket.AF_UNSPEC,
            ),
            trust_env=False, headers={"User-Agent": "StarryNightDiscordRelay/1.0"},
        )

    async def close(self) -> None:
        await self.session.close()

    async def send(self, url: str, subscription_id: str, event_id: str, secret: str, body: dict) -> tuple[int, bytes]:
        checked_callback(url, self.allowed_hosts)
        data, headers = signed_body(subscription_id, event_id, secret, body)
        async with self.session.post(url, data=data, headers=headers, allow_redirects=False) as result:
            if 300 <= result.status < 400:
                raise CallbackRejected("MCP callback redirects are prohibited")
            # No need to read event-delivery acknowledgement bodies.
            if body.get("type") != "verification":
                return result.status, b""
            raw = bytearray()
            async for chunk in result.content.iter_chunked(512):
                raw.extend(chunk)
                if len(raw) > MAX_CALLBACK_RESPONSE:
                    raise CallbackRejected("MCP callback verification response is too large")
            return result.status, bytes(raw)

    async def verify(self, url: str, subscription_id: str, challenge: str, secret: str) -> bool:
        status, raw = await self.send(
            url, subscription_id, f"verify-{challenge}", secret,
            {"type": "verification", "challenge": challenge},
        )
        if not 200 <= status < 300:
            return False
        try:
            answer = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            return False
        echoed = answer.get("challenge") if isinstance(answer, dict) else None
        return isinstance(echoed, str) and hmac.compare_digest(echoed.encode("utf-8"), challenge.encode("ascii"))
