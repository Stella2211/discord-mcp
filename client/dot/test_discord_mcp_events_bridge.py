import asyncio
import datetime
import unittest
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, patch

import discord

from discord_mcp_events_bridge import Bridge, Config, eligible, main

GUILD = 100000000000000001
CHANNEL = GUILD + 1
AUTHOR = GUILD + 2
OWN = GUILD + 3
MESSAGE = GUILD + 4
OTHER = GUILD + 5
LOGGER = "discord-mcp-events-bridge"
ENV = {
    "DISCORD_BOT_TOKEN": "fixture",
    "DISCORD_MCP_EVENTS_URL": "https://relay.example.com/events/bridge",
    "DISCORD_MCP_EVENTS_TOKEN": "e" * 64,
    "DISCORD_MCP_EVENTS_GUILD_IDS": str(GUILD),
    "DISCORD_MCP_EVENTS_CALLBACK_HOSTS": "callbacks.example.com",
}


def message(**changes):
    fields = dict(
        id=MESSAGE, guild=NS(id=GUILD), channel=NS(id=CHANNEL),
        author=NS(id=AUTHOR, bot=False), webhook_id=None,
        type=discord.MessageType.default,
        created_at=datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc),
    )
    return NS(**(fields | changes))


class FilteringTests(unittest.TestCase):
    def test_obsolete_settings_only_warn_and_cannot_select_guilds(self):
        old = {
            "SLACK_BOT_TOKEN": "private", "SLACK_CHANNEL_ID": "private",
            "SLACK_WEBHOOK_URL": "private", "DISCORD_SLACK_GUILD_CHANNELS": "private",
            "DISCORD_SLACK_GUILD_IDS": str(OTHER),
        }
        for mode in ("off", "observe", "replace", "private"):
            env = ENV | old | {"DISCORD_MCP_EVENTS_MODE": mode}
            with self.subTest(mode=mode), self.assertLogs(LOGGER, "WARNING") as logs:
                config = Config.from_env(env)
            self.assertEqual(config, Config.from_env(ENV))
            self.assertIn("DISCORD_MCP_EVENTS_MODE", logs.output[0])
            self.assertNotIn("private", str(logs.output))
            self.assertNotIn("fixture", repr(config))
            self.assertNotIn(ENV["DISCORD_MCP_EVENTS_TOKEN"], repr(config))
        with self.assertLogs(LOGGER, "WARNING"), self.assertRaisesRegex(ValueError, "GUILD_IDS"):
            Config.from_env(ENV | old | {"DISCORD_MCP_EVENTS_GUILD_IDS": ""})

    def test_invalid_config_stops_before_discord_login(self):
        for missing in ("DISCORD_BOT_TOKEN", "DISCORD_MCP_EVENTS_TOKEN", "DISCORD_MCP_EVENTS_GUILD_IDS"):
            env = {key: value for key, value in ENV.items() if key != missing}
            with patch("discord_mcp_events_bridge.os", environ=env), patch.object(Bridge, "run") as run:
                with self.assertLogs(LOGGER, "ERROR") as logs:
                    self.assertEqual(main(), 2)
                self.assertIn(missing, logs.output[0])
                run.assert_not_called()

    def test_guild_message_types_and_own_identity(self):
        config = Config.from_env(ENV)
        self.assertFalse(eligible(message(), config, None))
        for sample in (
            message(guild=None), message(guild=NS(id=OTHER)),
            message(author=NS(id=OWN, bot=True)), message(type=discord.MessageType.pins_add),
        ):
            self.assertFalse(eligible(sample, config, OWN))
        for sample in (message(), message(type=discord.MessageType.reply), message(channel=NS(id=OTHER))):
            self.assertTrue(eligible(sample, config, OWN))

    def test_direct_and_parent_channel_filters(self):
        thread = message(channel=NS(id=OTHER, parent_id=CHANNEL))
        for channel_id in (CHANNEL, OTHER):
            config = Config.from_env(ENV | {"DISCORD_MCP_EVENTS_CHANNEL_IDS": str(channel_id)})
            self.assertTrue(eligible(thread, config, OWN))
            self.assertFalse(eligible(message(channel=NS(id=AUTHOR)), config, OWN))

    def test_legacy_filters_are_honored_until_replaced(self):
        legacy = ENV | {
            "DISCORD_SLACK_CHANNEL_IDS": str(OTHER),
            "DISCORD_SLACK_IGNORE_AUTHOR_IDS": str(AUTHOR),
            "DISCORD_SLACK_INCLUDE_BOTS": "false",
        }
        with self.assertLogs(LOGGER, "WARNING") as logs:
            config = Config.from_env(legacy)
        self.assertEqual(config.channel_ids, {OTHER})
        self.assertEqual(config.ignore_author_ids, {AUTHOR})
        self.assertFalse(config.include_bots)
        self.assertNotIn(str(OTHER), str(logs.output))
        with self.assertLogs(LOGGER, "WARNING"):
            updated = Config.from_env(legacy | {
                "DISCORD_MCP_EVENTS_CHANNEL_IDS": str(CHANNEL),
                "DISCORD_MCP_EVENTS_IGNORE_AUTHOR_IDS": "", "DISCORD_MCP_EVENTS_INCLUDE_BOTS": "true",
            })
        self.assertTrue(eligible(message(webhook_id=OTHER), updated, OWN))

    def test_author_bot_and_webhook_filters(self):
        ignore = Config.from_env(ENV | {"DISCORD_MCP_EVENTS_IGNORE_AUTHOR_IDS": str(AUTHOR)})
        self.assertFalse(eligible(message(), ignore, OWN))
        users = Config.from_env(ENV | {"DISCORD_MCP_EVENTS_INCLUDE_BOTS": "false"})
        self.assertTrue(eligible(message(), users, OWN))
        for sample in (message(author=NS(id=AUTHOR, bot=True)), message(webhook_id=OTHER)):
            self.assertTrue(eligible(sample, Config.from_env(ENV), OWN))
            self.assertFalse(eligible(sample, users, OWN))

    def test_invalid_filters_fail_closed(self):
        for suffix in ("CHANNEL_IDS", "IGNORE_AUTHOR_IDS", "INCLUDE_BOTS"):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                Config.from_env(ENV | {f"DISCORD_MCP_EVENTS_{suffix}": "invalid"})


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bridge = Bridge(Config.from_env(ENV))
        self.publisher = AsyncMock()
        self.publisher.publish.return_value = True
        user = patch.object(Bridge, "user", NS(id=OWN))
        publisher = patch("discord_mcp_events_bridge.McpPublisher", return_value=self.publisher)
        user.start()
        publisher.start()
        self.addCleanup(user.stop)
        self.addCleanup(publisher.stop)
        self.addAsyncCleanup(self.bridge.close)
        await self.bridge.setup_hook()

    async def test_metadata_only_with_pending_and_recent_deduplication(self):
        sample = message(channel=NS(id=OTHER, parent_id=CHANNEL), webhook_id=AUTHOR)
        await self.bridge.on_message(message(guild=NS(id=OTHER)))
        await self.bridge.on_message(sample)
        await self.bridge.on_message(sample)
        await self.bridge.queue.join()
        await self.bridge.on_message(sample)
        await self.bridge.queue.join()
        self.publisher.publish.assert_awaited_once_with({
            "op": "emit", "timestamp": sample.created_at.isoformat(),
            "data": {
                "guild_id": str(GUILD), "channel_id": str(OTHER), "parent_channel_id": str(CHANNEL),
                "message_id": str(MESSAGE), "author_id": str(AUTHOR), "source": "webhook",
            },
        })

    async def test_failure_logs_ids_and_releases_pending(self):
        self.publisher.publish.side_effect = [False, True]
        with self.assertLogs(LOGGER, "WARNING") as logs:
            await self.bridge.on_message(message(content="private"))
            await self.bridge.queue.join()
        self.assertEqual(logs.records[0].getMessage(),
                         f"MCP Events delivery failed: guild_id={GUILD} channel_id={CHANNEL} message_id={MESSAGE}")
        await self.bridge.on_message(message())
        await self.bridge.queue.join()
        self.assertEqual(self.publisher.publish.await_count, 2)

    async def test_queue_full_drops_without_marking_pending(self):
        with patch.object(self.bridge.queue, "put_nowait", side_effect=asyncio.QueueFull):
            with self.assertLogs(LOGGER, "WARNING") as logs:
                await self.bridge.on_message(message())
        self.assertEqual(logs.records[0].getMessage(),
                         f"MCP Events queue full: guild_id={GUILD} channel_id={CHANNEL} message_id={MESSAGE}")
        self.assertNotIn(MESSAGE, self.bridge.queue.pending)
        self.publisher.publish.assert_not_awaited()

    async def test_publisher_error_does_not_log_details_or_stop_sender(self):
        self.publisher.publish.side_effect = [RuntimeError("private"), True]
        with self.assertLogs(LOGGER, "WARNING") as logs:
            await self.bridge.on_message(message())
            await self.bridge.on_message(message(id=MESSAGE + 1))
            await asyncio.wait_for(self.bridge.queue.join(), timeout=2)
        self.assertEqual(logs.output, [
            f"WARNING:{LOGGER}:MCP Events publisher error: guild_id={GUILD} channel_id={CHANNEL} message_id={MESSAGE}"
        ])
        self.assertEqual(self.bridge.recent, {MESSAGE + 1})
        self.assertFalse(self.bridge.queue.pending)
