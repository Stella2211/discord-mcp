import asyncio
import unittest
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, patch

from discord_mcp_events_bridge import Bridge, Config, QUEUE_LIMIT
from mcp_events_relay import McpPublisher, event_metadata
from test_discord_mcp_events_bridge import (
    AUTHOR, CHANNEL, ENV, GUILD, LOGGER, MESSAGE, OTHER, OWN, message,
)


class BacklogTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bridge = Bridge(Config.from_env(ENV | {
            "DISCORD_MCP_EVENTS_GUILD_IDS": f"{GUILD},{OTHER}",
        }))
        # Real sender and publisher, with neither HTTP sessions nor a poller.
        self.publisher = McpPublisher.__new__(McpPublisher)
        self.publisher.exchange = AsyncMock(side_effect=self.lookup)
        self.publisher.callback = AsyncMock()
        self.publisher.callback.send.return_value = (204, b"")
        self.publisher.close = AsyncMock()
        self.subscriptions = {"server": None}
        for target in (
            patch.object(Bridge, "user", NS(id=OWN)),
            patch("discord_mcp_events_bridge.McpPublisher", return_value=self.publisher),
        ):
            target.start()
            self.addCleanup(target.stop)
        self.addAsyncCleanup(self.bridge.close)
        await self.bridge.setup_hook()

    def lookup(self, item):
        data = item["data"]
        event = {
            "eventId": f"discord-{data['guild_id']}-{data['message_id']}",
            "timestamp": item["timestamp"], "data": data,
        }
        return {"jobs": [
            {"id": sub, "url": "https://callbacks.example.com/", "secret": "dummy", "event": event}
            for sub, channel in self.subscriptions.items()
            if channel is None or str(channel) in (data["channel_id"], data.get("parent_channel_id"))
        ]}

    async def drain(self):
        await asyncio.wait_for(self.bridge.queue.join(), timeout=2)

    @property
    def sent(self):
        return [(call.args[1], call.args[4]) for call in self.publisher.callback.send.await_args_list]

    async def test_nine_per_guild_stay_fifo_singles_after_filtering(self):
        samples = [message(id=MESSAGE + i, guild=NS(id=GUILD if i % 2 else OTHER)) for i in range(18)]
        for sample in samples:
            await self.bridge.on_message(sample)
        await self.bridge.on_message(message(id=MESSAGE + 20, author=NS(id=OWN, bot=True)))
        await self.bridge.on_message(samples[-1])
        await self.drain()
        self.assertEqual([event["data"] for _, event in self.sent],
                         [event_metadata(sample)["data"] for sample in samples])

    async def test_ten_use_numeric_latest_and_only_matching_omissions(self):
        thread = NS(id=OTHER, parent_id=AUTHOR)
        samples = [message(id=10**18 - 9 + i, channel=thread if i % 2 else NS(id=CHANNEL))
                   for i in range(10)]
        self.subscriptions.update({"parent": AUTHOR, "direct": CHANNEL, "unrelated": OWN})
        for sample in reversed(samples):
            await self.bridge.on_message(sample)
        await self.bridge.on_message(message(id=MESSAGE, guild=NS(id=OTHER), channel=NS(id=CHANNEL + 20)))
        await self.drain()
        server, parent, direct, other = self.sent
        self.assertEqual([server[0], parent[0], direct[0], other[0]], ["server", "parent", "direct", "server"])
        latest = event_metadata(samples[9])
        self.assertEqual(server[1]["eventId"], f"discord-{GUILD}-{samples[9].id}")
        self.assertEqual(server[1]["timestamp"], latest["timestamp"])
        thread_omitted = {"channel_id": str(OTHER), "count": 4, "oldest_message_id": str(samples[1].id)}
        channel_omitted = {"channel_id": str(CHANNEL), "count": 5, "oldest_message_id": str(samples[0].id)}
        self.assertEqual(server[1]["data"], latest["data"] | {
            "backlog": {"omitted_count": 9, "channels": [thread_omitted, channel_omitted]},
        })
        self.assertEqual(parent[1]["data"], latest["data"] | {
            "backlog": {"omitted_count": 4, "channels": [thread_omitted]},
        })
        self.assertEqual(direct[1]["data"], event_metadata(samples[8])["data"] | {
            "backlog": {"omitted_count": 4, "channels": [channel_omitted | {"count": 4}]},
        })
        self.assertEqual(other[1]["data"]["guild_id"], str(OTHER))
        self.assertNotIn("backlog", other[1]["data"])
        for sample in samples:
            await self.bridge.on_message(sample)
        await self.drain()
        self.assertEqual(len(self.sent), 4)

    async def test_failure_and_exception_retain_snapshot_success_only_removes_sent_ids(self):
        pending_sizes = []

        async def callback(*args):
            pending_sizes.append(len(self.bridge.queue.pending))
            if len(self.sent) == 1:
                await self.bridge.on_message(message(id=MESSAGE + 10))
                return 400, b""
            if len(self.sent) == 2:
                raise RuntimeError("private")
            if len(self.sent) == 3:
                await self.bridge.on_message(message(id=MESSAGE + 11))
            return 204, b""

        self.publisher.callback.send.side_effect = callback
        with patch("mcp_events_backlog.RETRY_SECONDS", 0), self.assertLogs(LOGGER, "WARNING") as logs:
            for i in range(10):
                await self.bridge.on_message(message(id=MESSAGE + i))
            await self.drain()
        self.assertNotIn("private", str(logs.output))
        self.assertEqual(pending_sizes, [10, 11, 11, 1])
        first, failed, retry, single = [event["data"] for _, event in self.sent]
        self.assertEqual(first["backlog"]["omitted_count"], 9)
        self.assertEqual(failed, retry)
        self.assertEqual(retry["message_id"], str(MESSAGE + 10))
        self.assertEqual(retry["backlog"], {"omitted_count": 10, "channels": [
            {"channel_id": str(CHANNEL), "count": 10, "oldest_message_id": str(MESSAGE)},
        ]})
        self.assertEqual(single, event_metadata(message(id=MESSAGE + 11))["data"])
        self.assertEqual(self.bridge.recent, set(range(MESSAGE, MESSAGE + 12)))

    async def test_partial_failure_retries_only_failed_subscription_then_sends_arrivals(self):
        self.subscriptions["thread"] = OTHER

        async def callback(url, sub, *args):
            if sub == "thread" and self.publisher.exchange.await_count == 2:
                await self.bridge.on_message(message(id=MESSAGE + 10))
                return 400, b""
            return 204, b""

        self.publisher.callback.send.side_effect = callback
        with patch("mcp_events_backlog.RETRY_SECONDS", 0), self.assertLogs(LOGGER, "WARNING"):
            for i in range(10):
                await self.bridge.on_message(message(id=MESSAGE + i, channel=NS(id=OTHER if i == 0 else CHANNEL)))
            await self.drain()
        server, failed, retry, arrival = self.sent
        self.assertEqual([sub for sub, _ in self.sent], ["server", "thread", "thread", "server"])
        self.assertEqual(server[1]["data"]["backlog"]["omitted_count"], 9)
        self.assertEqual(failed, retry)
        self.assertEqual(retry[1]["data"], event_metadata(message(channel=NS(id=OTHER)))["data"])
        self.assertEqual(arrival[1]["data"], event_metadata(message(id=MESSAGE + 10))["data"])

    async def test_incomplete_channel_lookup_retries_before_sending_any_callback(self):
        attempts = 0

        def lookup(item):
            nonlocal attempts
            attempts += 1
            return {"jobs": [{}]} if attempts == 2 else self.lookup(item)

        self.publisher.exchange.side_effect = lookup
        with patch("mcp_events_backlog.RETRY_SECONDS", 0), self.assertLogs(LOGGER, "WARNING"):
            for i in range(10):
                await self.bridge.on_message(message(id=MESSAGE + i, channel=NS(id=CHANNEL + i % 2)))
            await self.drain()
        self.assertEqual(attempts, 4)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0][1]["data"]["backlog"]["omitted_count"], 9)

    async def test_unavailable_guild_does_not_block_another_or_escape_queue_limit(self):
        self.publisher.exchange.side_effect = [{"jobs": []}, self.lookup(event_metadata(
            message(id=MESSAGE + 10, guild=NS(id=OTHER)),
        ))]
        with self.assertLogs(LOGGER, "WARNING"):
            for i in range(10):
                await self.bridge.on_message(message(id=MESSAGE + i))
            await self.bridge.on_message(message(id=MESSAGE + 10, guild=NS(id=OTHER)))
            async def other_delivered():
                while MESSAGE + 10 not in self.bridge.recent:
                    await asyncio.sleep(0)

            await asyncio.wait_for(other_delivered(), timeout=2)
            for i in range(11, QUEUE_LIMIT + 2):
                await self.bridge.on_message(message(id=MESSAGE + i))
        self.assertEqual(self.sent[0][1]["data"]["guild_id"], str(OTHER))
        self.assertEqual(len(self.bridge.queue.pending), QUEUE_LIMIT)
        self.assertIn(MESSAGE, self.bridge.queue.pending)
        self.assertNotIn(MESSAGE + QUEUE_LIMIT + 1, self.bridge.queue.pending)

    async def test_full_queue_of_distinct_channels_produces_one_bounded_callback(self):
        for i in range(QUEUE_LIMIT):
            await self.bridge.on_message(message(id=MESSAGE + i, channel=NS(id=CHANNEL + i)))
        await self.drain()
        self.assertEqual(len(self.sent), 1)
        backlog = self.sent[0][1]["data"]["backlog"]
        self.assertEqual(backlog["omitted_count"], QUEUE_LIMIT - 1)
        self.assertEqual(len(backlog["channels"]), QUEUE_LIMIT - 1)
        self.assertFalse(self.bridge.queue.pending)
