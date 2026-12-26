import asyncio
import base64
import datetime
import hashlib
import hmac
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, call, patch

from mcp_events_relay import EventsConfig, McpPublisher, event_metadata
from mcp_events_transport import CallbackRejected, PublicPinnedResolver, checked_callback, signed_body

HOST = "callbacks.example.com"
GUILD = 123456789012345678


class RelayTests(unittest.TestCase):
    def test_broker_is_required(self):
        with self.assertRaisesRegex(ValueError, "DISCORD_MCP_EVENTS_URL"):
            EventsConfig.from_env({})

    def test_explicit_guild_and_separate_callback_hosts(self):
        env = {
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
            ("DISCORD_MCP_EVENTS_GUILD_IDS", f"{GUILD},"),
            ("DISCORD_MCP_EVENTS_GUILD_IDS", str(2**64)),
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


class PublisherTimeoutTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Skip the HTTP session and background poller.
        self.publisher = McpPublisher.__new__(McpPublisher)
        self.publisher.config = SimpleNamespace(guilds={GUILD})
        self.publisher.callback = AsyncMock()
        self.publisher.exchange = AsyncMock(side_effect=asyncio.TimeoutError)

    async def test_publish_timeout_is_a_failure(self):
        self.assertFalse(await self.publisher.publish({"op": "emit"}))
        self.publisher.callback.send.assert_not_awaited()

    async def test_empty_jobs_and_rejected_callback_are_failures(self):
        data = {"guild_id": str(GUILD), "channel_id": "2", "message_id": "4"}
        event = {"data": data, "eventId": f"discord-{GUILD}-4"}
        job = {"event": event, "url": f"https://{HOST}/", "id": "sub", "secret": "dummy"}
        self.publisher.exchange.side_effect = [{"jobs": []}, {"jobs": [job]}, {"jobs": [job, job]}]
        self.publisher.callback.send.side_effect = [(400, b""), (400, b""), (204, b"")]
        metadata = {"op": "emit", "data": data}
        self.assertFalse(await self.publisher.publish(metadata))
        self.publisher.callback.send.assert_not_awaited()
        self.assertFalse(await self.publisher.publish(metadata))
        with self.assertLogs("discord-mcp-events-bridge", "WARNING") as logs:
            self.assertTrue(await self.publisher.publish(metadata))
        self.assertEqual(logs.records[0].getMessage(), f"MCP Events partial delivery: guild_id={GUILD} channel_id=2 message_id=4")

    async def test_verify_timeout_reports_failure_and_tolerates_ack_timeout(self):
        self.publisher.callback.verify.side_effect = asyncio.TimeoutError
        candidate = {"guild": GUILD, "id": "sub", "url": f"https://{HOST}/", "secret": "dummy"}
        with self.assertLogs("discord-mcp-events-bridge", level="WARNING") as logs:
            await self.publisher.verify_job({"candidate": candidate, "challenge": "test"})
        self.assertEqual(logs.records[0].getMessage(), f"MCP Events callback verification rejected: guild_id={GUILD}")
        self.publisher.exchange.assert_awaited_once_with(
            {"op": "verify", "id": "sub", "challenge": "test", "ok": False}
        )

    async def test_verification_stays_within_permitted_guilds(self):
        candidate = {"guild": GUILD + 1, "id": "sub", "url": f"https://{HOST}/", "secret": "dummy"}
        await self.publisher.verify_job({"candidate": candidate, "challenge": "test"})
        self.publisher.callback.verify.assert_not_awaited()
        self.publisher.exchange.assert_not_awaited()

    async def test_poll_timeouts_back_off_then_reset_on_success(self):
        self.publisher.exchange.side_effect = [asyncio.TimeoutError] * 3 + [{"pending": []}]
        with patch("mcp_events_relay.asyncio.sleep", side_effect=[None, None, None, asyncio.CancelledError]) as sleep:
            with self.assertRaises(asyncio.CancelledError):
                await self.publisher.poll_verifications()
        self.assertEqual(sleep.await_args_list, [call(2), call(4), call(5), call(1)])

    async def test_delivery_timeouts_retry_same_event_log_and_deduplicate(self):
        self.publisher.callback.send.side_effect = asyncio.TimeoutError
        data = {"guild_id": str(GUILD), "channel_id": "2", "message_id": "4"}
        event = {"data": data, "eventId": f"discord-{GUILD}-4"}
        job = {"event": event, "url": f"https://{HOST}/", "id": "sub", "secret": "dummy"}
        with patch("mcp_events_relay.asyncio.sleep") as sleep, self.assertLogs("discord-mcp-events-bridge", "WARNING") as logs:
            self.assertTrue(await self.publisher.deliver_job(job, data))
        self.assertEqual(logs.records[0].getMessage(), f"MCP Events callback unconfirmed: guild_id={GUILD} channel_id=2 message_id=4")
        expected = call(job["url"], "sub", event["eventId"], "dummy", event)
        self.assertEqual(self.publisher.callback.send.await_args_list, [expected] * 3)
        self.assertEqual(sleep.await_args_list, [call(0.25), call(0.5)])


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
