import asyncio
import base64
import datetime
import hashlib
import hmac
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from mcp_events_relay import EventsConfig, event_metadata
from mcp_events_transport import CallbackRejected, PublicPinnedResolver, checked_callback, signed_body

HOST = "callbacks.example.com"
GUILD = 123456789012345678


class RelayTests(unittest.TestCase):
    def test_default_service_keeps_slack_unchanged(self):
        self.assertIsNone(EventsConfig.from_env({}))

    def test_explicit_guild_and_separate_callback_hosts(self):
        env = {
            "DISCORD_MCP_EVENTS_MODE": "observe",
            "DISCORD_MCP_EVENTS_URL": "https://relay.example.com/events/bridge",
            "DISCORD_MCP_EVENTS_TOKEN": "e" * 64,
            "DISCORD_MCP_EVENTS_GUILD_IDS": str(GUILD),
            "DISCORD_MCP_EVENTS_CALLBACK_HOSTS": HOST,
        }
        cfg = EventsConfig.from_env(env)
        self.assertEqual(cfg.guilds, {GUILD})
        self.assertEqual(cfg.callback_hosts, {HOST})
        for name, value in [
            ("DISCORD_MCP_EVENTS_URL", "https://relay.example.com:343/events/bridge"),
            ("DISCORD_MCP_EVENTS_URL", "https://relay.example.com/events/bridge?secret=1"),
            ("DISCORD_MCP_EVENTS_GUILD_IDS", ""),
            ("DISCORD_MCP_EVENTS_CALLBACK_HOSTS", "*.example.com"),
            ("DISCORD_MCP_EVENTS_TOKEN", "bad"),
            ("DISCORD_MCP_EVENTS_ACCESS_ID", "missing pair"),
        ]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                EventsConfig.from_env({**env, name: value})

    def test_metadata_has_no_user_text_embedding_or_attachment(self):
        msg = SimpleNamespace(
            guild=SimpleNamespace(id=GUILD), channel=SimpleNamespace(id=2, parent_id=3),
            id=4, author=SimpleNamespace(id=5, bot=True), webhook_id=6,
            created_at=datetime.datetime.now(datetime.timezone.utc),
            content="Never transmit this text", attachments=["private"], embeds=["private"],
        )
        self.assertEqual(event_metadata(msg)["data"], {
            "guild_id": str(GUILD), "channel_id": "2", "parent_channel_id": "3",
            "message_id": "4", "author_id": "5", "source": "webhook",
        })

    def test_destination_canonical_allowlist(self):
        allowed = frozenset({HOST})
        self.assertEqual(checked_callback(f"https://{HOST}/webhook", allowed), HOST)
        for invalid in (
            f"http://{HOST}/webhook", f"https://{HOST}:8080/path", f"https://{HOST}.invalid/",
            f"https://attacker@{HOST}/", f"https://{HOST}/path#key", "https://127.0.0.1/",
            f"https://{HOST}/trailing\n",
        ):
            with self.subTest(invalid=invalid), self.assertRaises(CallbackRejected):
                checked_callback(invalid, allowed)

    def test_signature_is_over_exact_utf8_body(self):
        key = bytes(range(32))
        secret = "whsec_" + base64.b64encode(key).decode()
        body, headers = signed_body("sub_1", "evt_2", secret, {"text": "確認"}, 1234)
        self.assertEqual(body, '{"text":"確認"}'.encode())
        expected = base64.b64encode(hmac.digest(key, b"evt_2.1234." + body, hashlib.sha256)).decode()
        self.assertEqual(headers["webhook-signature"], f"v1,{expected}")
        self.assertEqual(headers["webhook-id"], "evt_2")
        self.assertEqual(headers["X-MCP-Subscription-Id"], "sub_1")


class DnsTests(unittest.IsolatedAsyncioTestCase):
    async def test_mixed_dns_rejected_and_public_address_pinned(self):
        resolver = PublicPinnedResolver(frozenset({HOST}))
        loop = asyncio.get_running_loop()
        good = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.215.14", 443))
        bad = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.1.2.3", 443))
        with patch.object(loop, "getaddrinfo", AsyncMock(return_value=[good, bad])):
            with self.assertRaises(CallbackRejected):
                await resolver.resolve(HOST, 443)
        with patch.object(loop, "getaddrinfo", AsyncMock(return_value=[good])):
            self.assertEqual((await resolver.resolve(HOST, 443))[0]["host"], "93.184.215.14")
        with self.assertRaises(CallbackRejected):
            await resolver.resolve("different.example.com", 443)
