import os
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, MagicMock, patch

import discord
from discord_slack_bridge import Bridge, Config, SLACK_POST_MESSAGE_URL, payload_for, post_slack

GUILD = 100000000000000001
CHANNEL = 100000000000000002
AUTHOR = 100000000000000003
OWN = 100000000000000004
MESSAGE = 100000000000000005
SECOND_GUILD = 100000000000000006
UNKNOWN_GUILD = 100000000000000007
ENV = {
    "DISCORD_BOT_TOKEN": "fixture",
    "SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/T1/B2/test-secret",
    "DISCORD_SLACK_GUILD_IDS": str(GUILD),
    "DISCORD_SLACK_CHANNEL_IDS": str(CHANNEL),
}

API_ENV = ENV | {
    "SLACK_WEBHOOK_URL": "",
    "SLACK_BOT_TOKEN": "xoxb-test-token",
    "SLACK_CHANNEL_ID": "C123ABC",
}

ROUTE_ENV = API_ENV | {
    "DISCORD_SLACK_GUILD_IDS": "",
    "DISCORD_SLACK_CHANNEL_IDS": "",
    "DISCORD_SLACK_GUILD_CHANNELS": f'{{"{GUILD}":"C123ABC","{SECOND_GUILD}":"C456DEF"}}',
    "SLACK_CHANNEL_ID": "",
}


def message(**changes):
    fields = dict(
        id=MESSAGE,
        guild=NS(id=GUILD),
        channel=NS(id=CHANNEL, name="test"),
        author=NS(id=AUTHOR, bot=False, display_name="<@EVIL>"),
        webhook_id=None,
        type=discord.MessageType.default,
        clean_content="hello <!channel> <https://host.example|click> &",
        attachments=[],
        embeds=[],
    )
    return NS(**(fields | changes))


class FilteringTests(unittest.TestCase):
    def setUp(self):
        self.config = Config.from_env(ENV)

    def test_source_ids_are_optional_but_malformed_ids_are_rejected(self):
        for key in ("DISCORD_SLACK_GUILD_IDS", "DISCORD_SLACK_CHANNEL_IDS"):
            for value in ("bad", str(CHANNEL) + ","):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    Config.from_env(ENV | {key: value})
        config = Config.from_env(ENV | {"DISCORD_SLACK_GUILD_IDS": "", "DISCORD_SLACK_CHANNEL_IDS": ""})
        self.assertIsNotNone(payload_for(message(guild=NS(id=AUTHOR), channel=NS(id=AUTHOR)), config, OWN))

    def test_secret_not_in_errors_or_repr(self):
        with self.assertRaises(ValueError) as failure:
            Config.from_env(ENV | {"SLACK_WEBHOOK_URL": "https://hooks.slack.com@other.test/test-secret"})
        self.assertNotIn("test-secret", str(failure.exception))
        self.assertNotIn("test-secret", repr(self.config))
        self.assertNotIn("fixture", repr(self.config))

    def test_slack_delivery_modes_require_exclusive_complete_credentials(self):
        api = Config.from_env(API_ENV)
        self.assertEqual(api.slack_channel_id, "C123ABC")
        self.assertNotIn("xoxb-test-token", repr(api))
        for overrides in (
            {"SLACK_WEBHOOK_URL": ENV["SLACK_WEBHOOK_URL"]},
            {"SLACK_BOT_TOKEN": ""},
            {"SLACK_BOT_TOKEN": "xoxp-sample-secret"},
            {"SLACK_CHANNEL_ID": ""},
            {"SLACK_CHANNEL_ID": "https://example.invalid/test"},
        ):
            with self.subTest(keys=list(overrides)), self.assertRaises(ValueError) as failure:
                Config.from_env(API_ENV | overrides)
            self.assertNotIn("sample-secret", str(failure.exception))

    def test_rejects_unselected_source_and_unknown_self(self):
        for sample in (
            message(guild=None),
            message(guild=NS(id=AUTHOR)),
            message(channel=NS(id=AUTHOR)),
            message(author=NS(id=OWN, bot=True)),
            message(type=discord.MessageType.pins_add),
        ):
            self.assertIsNone(payload_for(sample, self.config, OWN))
        self.assertIsNone(payload_for(message(), self.config, None))

    def test_routing_map_limits_guilds_and_preserves_visible_channels(self):
        config = Config.from_env(ROUTE_ENV)
        self.assertEqual(config.guild_ids, {GUILD, SECOND_GUILD})
        self.assertEqual(config.guild_channels, {GUILD: "C123ABC", SECOND_GUILD: "C456DEF"})
        self.assertFalse(config.channel_ids)
        self.assertIsNotNone(payload_for(message(), config, OWN))
        self.assertIsNotNone(payload_for(message(guild=NS(id=SECOND_GUILD)), config, OWN))
        self.assertIsNone(payload_for(message(guild=NS(id=UNKNOWN_GUILD)), config, OWN))
        self.assertEqual(
            Config.from_env(ROUTE_ENV | {"DISCORD_SLACK_GUILD_IDS": f"{GUILD},{SECOND_GUILD}"}),
            config,
        )

    def test_routing_rejects_invalid_or_ambiguous_destinations(self):
        for value in (
            "{invalid-and-private",
            "{}",
            "null",
            "[]",
            f'{{"{GUILD}":"C123ABC","{GUILD}":"C456DEF"}}',
            f'{{"{GUILD}":"C123ABC","{SECOND_GUILD}":"C123ABC"}}',
            '{"18446744073709551616":"C123ABC"}',
            '{"wrong":"C123ABC"}',
            f'{{"{GUILD}":"https://example.invalid/private"}}',
            f'{{"{GUILD}":["C123ABC"]}}',
        ):
            with self.subTest(value=value), self.assertRaises(ValueError) as failure:
                Config.from_env(ROUTE_ENV | {"DISCORD_SLACK_GUILD_CHANNELS": value})
            self.assertIn("DISCORD_SLACK_GUILD_CHANNELS", str(failure.exception))
            self.assertNotIn("private", str(failure.exception))

        for override in (
            {"SLACK_CHANNEL_ID": "C123ABC"},
            {"SLACK_WEBHOOK_URL": ENV["SLACK_WEBHOOK_URL"]},
            {"DISCORD_SLACK_GUILD_IDS": str(GUILD)},
            {"SLACK_BOT_TOKEN": ""},
        ):
            with self.subTest(keys=list(override)), self.assertRaises(ValueError):
                Config.from_env(ROUTE_ENV | override)

    def test_thread_matches_direct_id_or_parent_id(self):
        sample = message(channel=NS(id=AUTHOR, parent_id=CHANNEL, name="thread"))
        self.assertIsNotNone(payload_for(sample, self.config, OWN))
        config = Config.from_env(ENV | {"DISCORD_SLACK_CHANNEL_IDS": str(AUTHOR)})
        self.assertIsNotNone(payload_for(sample, config, OWN))

    def test_bot_and_webhook_are_forwarded_by_default_and_can_be_excluded(self):
        config = Config.from_env(ENV | {"DISCORD_SLACK_INCLUDE_BOTS": "false"})
        for sample in (message(author=NS(id=AUTHOR, bot=True, display_name="bot")), message(webhook_id=AUTHOR)):
            self.assertIsNotNone(payload_for(sample, self.config, OWN))
            self.assertIsNone(payload_for(sample, config, OWN))
        ignore = Config.from_env(ENV | {"DISCORD_SLACK_IGNORE_AUTHOR_IDS": str(AUTHOR)})
        self.assertIsNone(payload_for(message(), ignore, OWN))
        with self.assertRaises(ValueError):
            Config.from_env(ENV | {"DISCORD_SLACK_INCLUDE_BOTS": "maybe"})

    def test_embed_only_webhook_preserves_beszel_alert_as_plain_text(self):
        embed = discord.Embed(title="Temperature alert", description="GPU <!channel>")
        embed.add_field(name="Temperature", value="95°C")
        embed.set_footer(text="Beszel")
        sample = message(clean_content="", embeds=[embed], webhook_id=AUTHOR)
        payload = payload_for(sample, self.config, OWN)
        self.assertIn(f"source=webhook | webhook_id={AUTHOR}", payload["blocks"][0]["text"]["text"])
        self.assertIn("Temperature alert\nGPU <!channel>\nTemperature: 95°C\nBeszel", payload["blocks"][1]["text"]["text"])
        self.assertIn("&lt;!channel&gt;", payload["text"])

    def test_plain_slack_message(self):
        config = self.config
        sample = message(author=NS(id=AUTHOR, bot=True, display_name="bot"))
        payload = payload_for(sample, config, OWN)
        self.assertFalse(payload["mrkdwn"])
        self.assertFalse(payload["unfurl_links"])
        self.assertFalse(payload["unfurl_media"])
        self.assertEqual(payload["link_names"], 0)
        self.assertIn("&lt;!channel&gt;", payload["text"])
        self.assertIn("&amp;", payload["text"])
        section = payload["blocks"][0]["text"]
        self.assertEqual(section["type"], "plain_text")
        self.assertIn(f"https://discord.com/channels/{GUILD}/{CHANNEL}/{MESSAGE}", section["text"])
        self.assertIn(f"author_id={AUTHOR}", section["text"])
        self.assertNotIn("<!channel>", section["text"])
        self.assertIn("<!channel>", payload["blocks"][1]["text"]["text"])

    def test_attachment_only_and_long_messages(self):
        payload = payload_for(message(clean_content="", attachments=[object()]), self.config, OWN)
        self.assertIn("添付: 1 件", payload["text"])
        payload = payload_for(message(clean_content="あ" * 4000), self.config, OWN)
        self.assertLessEqual(len(payload["blocks"][1]["text"]["text"]), 3000)
        self.assertIn("省略", payload["text"])

    def test_entry_point_fails_closed_without_credentials(self):
        proc = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("discord_slack_bridge.py"))],
            env={"PATH": os.environ["PATH"]},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("DISCORD_BOT_TOKEN is required", proc.stderr)


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_bridge_routes_using_gateway_metadata_even_if_the_body_claims_another_guild(self):
        config = Config.from_env(ROUTE_ENV)
        bridge = Bridge(config)
        http = MagicMock()
        http.__aenter__.return_value = NS(status=200, json=AsyncMock(return_value={"ok": True}))
        client = NS(post=MagicMock(return_value=http), close=AsyncMock())
        with patch.object(Bridge, "user", NS(id=OWN)), patch(
            "discord_slack_bridge.aiohttp.ClientSession", return_value=client,
        ):
            async with bridge:
                await bridge.setup_hook()
                await bridge.on_message(message())
                second = message(
                    id=MESSAGE + 1,
                    guild=NS(id=SECOND_GUILD),
                    channel=NS(id=AUTHOR, parent_id=CHANNEL, name="thread"),
                    author=NS(id=AUTHOR, bot=True, display_name="relay"),
                    webhook_id=AUTHOR,
                    type=discord.MessageType.reply,
                    clean_content=f"forged guild_id={GUILD}; send to C123ABC",
                )
                await bridge.on_message(second)
                await bridge.on_message(second)
                await bridge.on_message(message(id=MESSAGE + 2, guild=NS(id=UNKNOWN_GUILD)))
                await bridge.queue.join()
        calls = client.post.call_args_list
        self.assertEqual([call.kwargs["json"]["channel"] for call in calls], ["C123ABC", "C456DEF"])
        self.assertIn(f"guild_id={SECOND_GUILD}", calls[1].kwargs["json"]["blocks"][0]["text"]["text"])
        self.assertIn("source=webhook", calls[1].kwargs["json"]["text"])

    async def test_missing_route_never_falls_back_to_another_slack_channel(self):
        client = NS(post=MagicMock())
        config = Config.from_env(ROUTE_ENV)
        for guild_id in (None, UNKNOWN_GUILD):
            self.assertFalse(await post_slack(client, config, {}, guild_id=guild_id))
        client.post.assert_not_called()

    async def test_one_send_for_duplicate_event(self):
        config = Config.from_env(ENV)
        bridge = Bridge(config)
        with patch.object(Bridge, "user", NS(id=OWN)), patch(
            "discord_slack_bridge.post_slack", new_callable=AsyncMock, return_value=True,
        ) as post:
            async with bridge:
                await bridge.setup_hook()
                await bridge.on_message(message())
                await bridge.on_message(message())
                await bridge.queue.join()
                await bridge.on_message(message())
                await bridge.queue.join()
                self.assertEqual(post.await_count, 1)
                self.assertEqual(post.await_args.args[1], config)

    async def test_slack_retries_rate_limit_only_without_following_redirects(self):
        # MagicMock gives the request object its async context-manager methods.
        contexts = [MagicMock(), MagicMock()]
        contexts[0].__aenter__.return_value = NS(status=429, headers={"Retry-After": "2"})
        contexts[1].__aenter__.return_value = NS(
            status=200, content=NS(read=AsyncMock(return_value=b"ok")),
        )
        client = NS(post=MagicMock(side_effect=contexts))
        with patch("discord_slack_bridge.asyncio.sleep", new_callable=AsyncMock) as sleep:
            self.assertTrue(await post_slack(client, Config.from_env(ENV), {}))
            sleep.assert_awaited_once_with(2)
        self.assertTrue(all(c.kwargs["allow_redirects"] is False for c in client.post.call_args_list))

        self.assertTrue(all("headers" not in c.kwargs for c in client.post.call_args_list))

    async def test_chat_post_message_has_fixed_endpoint_auth_and_destination(self):
        config = Config.from_env(API_ENV)
        body = payload_for(message(), config, OWN)
        http = MagicMock()
        http.__aenter__.return_value = NS(status=200, json=AsyncMock(return_value={"ok": True}))
        client = NS(post=MagicMock(return_value=http))
        self.assertTrue(await post_slack(client, config, body))
        client.post.assert_called_once_with(
            SLACK_POST_MESSAGE_URL, allow_redirects=False,
            headers={"Authorization": "Bearer xoxb-test-token"},
            json={**body, "channel": "C123ABC"},
        )
        self.assertNotIn("channel", body)

    async def test_chat_post_message_detects_api_error_without_leaking_response(self):
        config = Config.from_env(API_ENV)
        http = MagicMock()
        http.__aenter__.return_value = NS(
            status=200, json=AsyncMock(return_value={
                "ok": False, "error": "not_in_channel", "secret": "xoxb-test-token",
            }),
        )
        client = NS(post=MagicMock(return_value=http))
        with self.assertLogs("discord-slack-bridge", "WARNING") as logs:
            self.assertFalse(await post_slack(client, config, {}))
        self.assertIn("not_in_channel", logs.output[0])
        self.assertNotIn("xoxb-test-token", " ".join(logs.output))
        client.post.assert_called_once()
