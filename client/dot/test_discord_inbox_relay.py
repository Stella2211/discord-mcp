import datetime
import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import aiohttp

import discord

from discord_inbox_relay import Config, confirm_reply, metadata, send

GUILD = 111111111111111111
BOT = 222222222222222222


def message(**kwargs):
    return SimpleNamespace(**({
        "id": 333333333333333333,
        "guild": SimpleNamespace(id=GUILD),
        "channel": SimpleNamespace(id=444444444444444444, parent_id=555555555555555555),
        "author": SimpleNamespace(id=666666666666666666),
        "type": discord.MessageType.default,
        "reference": None,
        "mentions": [],
        "content": "will not be retained",
        "attachments": ["will not be retained"],
        "created_at": datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc),
    } | kwargs))


def reference(**kwargs):
    return SimpleNamespace(**({
        "guild_id": GUILD,
        "channel_id": 444444444444444444,
        "message_id": 777777777777777777,
        "resolved": None,
        "cached_message": None,
    } | kwargs))


class InboxTests(unittest.IsolatedAsyncioTestCase):
    def test_scope_and_metadata(self):
        args = BOT, {GUILD}
        self.assertIsNone(metadata(message(guild=None), *args))
        self.assertIsNone(metadata(message(guild=SimpleNamespace(id=0)), *args))
        self.assertIsNone(metadata(message(author=SimpleNamespace(id=BOT)), *args))
        payload, lookup = metadata(message(), *args)
        self.assertIsNone(lookup)
        self.assertEqual(payload, {
            "guild_id": str(GUILD),
            "channel_id": "444444444444444444",
            "message_id": "333333333333333333",
            "sent_at": "2026-01-01T00:00:00+00:00",
            "is_mentioned": False,
        })
        payload, _ = metadata(message(mentions=[SimpleNamespace(id=BOT)]), *args)
        self.assertTrue(payload["is_mentioned"])

    async def test_only_real_same_guild_replies_count_without_notification(self):
        ref = reference(resolved=message(author=SimpleNamespace(id=BOT)))
        payload, lookup = metadata(message(type=discord.MessageType.reply, reference=ref), BOT, {GUILD})
        self.assertIsNone(lookup)
        self.assertTrue(payload["is_mentioned"])
        payload, lookup = metadata(message(reference=ref), BOT, {GUILD})
        self.assertFalse(payload["is_mentioned"])
        self.assertIsNone(lookup)
        payload, lookup = metadata(
            message(type=discord.MessageType.reply, reference=reference(guild_id=0)),
            BOT, {GUILD},
        )
        self.assertFalse(payload["is_mentioned"])
        self.assertIsNone(lookup)
        ref = reference()
        payload, lookup = metadata(message(type=discord.MessageType.reply, reference=ref), BOT, {GUILD})
        fetch = AsyncMock(return_value=message(author=SimpleNamespace(id=BOT)))
        client = Mock()
        client.get_partial_messageable.return_value.fetch_message = fetch
        await confirm_reply(client, payload, lookup, BOT)
        client.get_partial_messageable.assert_called_once_with(ref.channel_id, guild_id=GUILD)
        fetch.assert_awaited_once_with(ref.message_id)
        self.assertTrue(payload["is_mentioned"])
        payload["is_mentioned"] = False
        for error in (TimeoutError, aiohttp.ClientConnectionError, OSError):
            fetch.side_effect = error
            await confirm_reply(client, payload, lookup, BOT)
            self.assertFalse(payload["is_mentioned"])
        fetch.side_effect = asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await confirm_reply(client, payload, lookup, BOT)

    async def test_delivery_does_not_follow_redirects(self):
        url = "https://inbox.example.com/events/inbox"
        env = {
            "DISCORD_MCP_INBOX_URL": url,
            "DISCORD_MCP_INBOX_GUILD_IDS": str(GUILD),
            "DISCORD_MCP_INBOX_TOKEN": "a" * 64,
            "DISCORD_BOT_TOKEN": "synthetic",
        }
        self.assertEqual(Config.from_env(env).url, url)
        with self.assertRaises(ValueError):
            Config.from_env(env | {"DISCORD_MCP_INBOX_URL": url + "?redirect=test"})
        response = AsyncMock()
        response.__aenter__.return_value.status = 302
        session = Mock()
        session.post.return_value = response
        payload, _ = metadata(message(), BOT, {GUILD})
        with self.assertLogs("discord-inbox-relay", "WARNING"):
            await send(session, url, payload)
        session.post.assert_called_once_with(url, json=payload, allow_redirects=False)

    async def test_delivery_retries_transient_failures_only_and_caps_wait(self):
        url = "https://inbox.example.com/events/inbox"
        payload, _ = metadata(message(), BOT, {GUILD})

        def outcome(status, headers=None):
            context = AsyncMock()
            context.__aenter__.return_value = SimpleNamespace(status=status, headers=headers or {})
            return context

        session = Mock()
        session.post.side_effect = [
            aiohttp.ClientConnectionError(), outcome(429, {"Retry-After": "120"}), outcome(204),
        ]
        with patch("discord_inbox_relay.asyncio.sleep", new_callable=AsyncMock) as sleep:
            await send(session, url, payload)
        self.assertEqual(session.post.call_count, 3)
        self.assertEqual([call.args for call in sleep.await_args_list], [(0.5,), (2,)])

        session.post.reset_mock(side_effect=True)
        session.post.side_effect = [outcome(503)] * 3
        with self.assertLogs("discord-inbox-relay", "WARNING"):
            with patch("discord_inbox_relay.asyncio.sleep", new_callable=AsyncMock) as sleep:
                await send(session, url, payload)
        self.assertEqual(session.post.call_count, 3)
        self.assertEqual(sleep.await_count, 2)
