"""Authenticated Discord Gateway -> MCP event broker bridge."""

import asyncio
import json
import logging
import re
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import aiohttp

from mcp_events_transport import CallbackRejected, CallbackTransport, DNS_NAME

LOG = logging.getLogger("discord-slack-bridge")
MAX_REPLY_BYTES = 256 * 1024
SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")


@dataclass(frozen=True)
class EventsConfig:
    mode: str
    url: str
    guilds: frozenset[int]
    callback_hosts: frozenset[str]
    token: str = field(repr=False)
    access_id: str = field(default="", repr=False)
    access_secret: str = field(default="", repr=False)

    @classmethod
    def from_env(cls, env):
        mode = env.get("DISCORD_MCP_EVENTS_MODE", "off").strip()
        if mode == "off":
            return None
        if mode not in ("observe", "replace"):
            raise ValueError("DISCORD_MCP_EVENTS_MODE must be off, observe or replace")
        url = env.get("DISCORD_MCP_EVENTS_URL", "").strip()
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https" or not parsed.hostname or not DNS_NAME.fullmatch(parsed.hostname)
            or parsed.netloc != parsed.hostname or parsed.path != "/events/bridge"
            or parsed.query or parsed.fragment or any(ord(ch) <= 32 or ord(ch) >= 127 for ch in url)
        ):
            raise ValueError("DISCORD_MCP_EVENTS_URL must be the exact HTTPS broker URL")
        token = env.get("DISCORD_MCP_EVENTS_TOKEN", "").strip()
        if not re.fullmatch(r"[a-f0-9]{64}", token):
            raise ValueError("DISCORD_MCP_EVENTS_TOKEN must be a 32-byte hex token")
        guilds = [x.strip() for x in env.get("DISCORD_MCP_EVENTS_GUILD_IDS", "").split(",")]
        if not guilds or not all(SNOWFLAKE.fullmatch(x) and int(x) < 2**64 for x in guilds):
            raise ValueError("DISCORD_MCP_EVENTS_GUILD_IDS must explicitly list the permitted Discord guild IDs")
        hosts = frozenset(x.strip() for x in env.get("DISCORD_MCP_EVENTS_CALLBACK_HOSTS", "").split(","))
        if not hosts or not all(DNS_NAME.fullmatch(h) for h in hosts):
            raise ValueError("DISCORD_MCP_EVENTS_CALLBACK_HOSTS must explicitly list approved callback hosts")
        access_id = env.get("DISCORD_MCP_EVENTS_ACCESS_ID", "").strip()
        access_secret = env.get("DISCORD_MCP_EVENTS_ACCESS_SECRET", "").strip()
        if bool(access_id) != bool(access_secret):
            raise ValueError("Both Cloudflare Access service credentials are required when used")
        return cls(mode, url, frozenset(map(int, guilds)), hosts, token, access_id, access_secret)


def event_metadata(message):
    data = {
        "guild_id": str(message.guild.id),
        "channel_id": str(message.channel.id),
        "message_id": str(message.id),
        "author_id": str(message.author.id),
        "source": "webhook" if message.webhook_id is not None else "bot" if message.author.bot else "user",
    }
    parent = getattr(message.channel, "parent_id", None)
    if parent is not None:
        data["parent_channel_id"] = str(parent)
    return {"op": "emit", "timestamp": message.created_at.isoformat(), "data": data}


class McpPublisher:
    def __init__(self, config):
        self.config = config
        self.callback = CallbackTransport(config.callback_hosts)
        headers = {"Authorization": f"Bearer {config.token}", "User-Agent": "StarryNightDiscordRelay/1.0"}
        if config.access_id:
            headers["CF-Access-Client-Id"] = config.access_id
            headers["CF-Access-Client-Secret"] = config.access_secret
        self.session = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=4), headers=headers, trust_env=False,
        )
        self.challenge_loop = asyncio.create_task(self.poll_verifications())

    async def close(self):
        self.challenge_loop.cancel()
        await asyncio.gather(self.challenge_loop, return_exceptions=True)
        await self.callback.close()
        await self.session.close()

    async def exchange(self, payload):
        async with self.session.post(
            self.config.url, json=payload, allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=25 if payload["op"] == "poll" else 4),
        ) as response:
            if response.status != 200:
                return None
            raw = bytearray()
            async for part in response.content.iter_chunked(8192):
                raw.extend(part)
                if len(raw) > MAX_REPLY_BYTES:
                    return None
            result = json.loads(raw)
            return result if isinstance(result, dict) else None

    async def verify_job(self, job):
        try:
            sub = job["candidate"]
            id_, challenge = sub["id"], job["challenge"]
            if int(sub["guild"]) not in self.config.guilds:
                return
        except (KeyError, TypeError, ValueError):
            return
        try:
            ok = await self.callback.verify(sub["url"], id_, challenge, sub["secret"])
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError, TypeError, KeyError):
            ok = False
        if ok:
            LOG.info("MCP Events signed callback challenge verified")
        else:
            try:
                host = urlsplit(sub.get("url", "")).hostname
            except (ValueError, TypeError):
                host = None
            LOG.warning("MCP Events callback verification rejected (host: %s)", host if host and DNS_NAME.fullmatch(host) else "(invalid)")
        try:
            await self.exchange({"op": "verify", "id": id_, "challenge": challenge, "ok": ok})
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError):
            pass

    async def poll_verifications(self):
        delay = 1
        while True:
            try:
                result = await self.exchange({"op": "poll"})
                pending = (result or {}).get("pending")
                if isinstance(pending, list):
                    delay = 1
                    if pending:
                        await asyncio.gather(*(self.verify_job(job) for job in pending[:16]))
                else:
                    delay = min(5, 2 * delay)
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError):
                delay = min(5, 2 * delay)
            await asyncio.sleep(delay)

    async def deliver_job(self, job, data):
        try:
            event = job["event"]
            if event["data"] != data or event["eventId"] != f"discord-{data['guild_id']}-{data['message_id']}":
                return False
            url, id_, secret = job["url"], job["id"], job["secret"]
        except (KeyError, TypeError, ValueError):
            return False
        may_have_delivered = False
        for attempt in range(3):
            try:
                status, _ = await self.callback.send(url, id_, event["eventId"], secret, event)
                if 200 <= status < 300:
                    LOG.info("MCP Events callback accepted Discord post %s", data["message_id"])
                    return True
                if status >= 500:
                    may_have_delivered = True
                elif status != 429:
                    break
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
                # Reply may have been lost. Retry the same ID and do not also
                # send a second Slack notification if acceptance is uncertain.
                may_have_delivered = True
            except (CallbackRejected, TypeError, ValueError):
                break
            if attempt != 2:
                await asyncio.sleep(0.25 * 2**attempt)
        return may_have_delivered

    async def publish(self, metadata) -> bool:
        if metadata is None:
            return False
        try:
            response = await self.exchange(metadata)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError):
            return False  # This exchange cannot itself send OpenAI callbacks.
        jobs = (response or {}).get("jobs")
        if not isinstance(jobs, list) or not jobs:
            return False
        return any(await asyncio.gather(*(self.deliver_job(job, metadata["data"]) for job in jobs[:16])))
