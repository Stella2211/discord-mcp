#!/usr/bin/env python3
"""Publish Discord guild message metadata to MCP Events."""

import asyncio
import logging
import os
from collections import deque
from dataclasses import dataclass, field

import discord

from mcp_events_backlog import Backlog
from mcp_events_relay import EventsConfig, McpPublisher, event_metadata, log_delivery_failure, read_ids

LOG = logging.getLogger("discord-mcp-events-bridge")
QUEUE_LIMIT = 100
RECENT_LIMIT = 2048
OBSOLETE_SETTINGS = (
    "DISCORD_MCP_EVENTS_MODE", "DISCORD_SLACK_GUILD_IDS", "DISCORD_SLACK_GUILD_CHANNELS",
    "SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_WEBHOOK_URL",
)


def filter_key(env, suffix):
    current = f"DISCORD_MCP_EVENTS_{suffix}"
    legacy = f"DISCORD_SLACK_{suffix}"
    if legacy in env:
        LOG.warning("%s is deprecated; use %s", legacy, current)
        if current not in env:
            return legacy
    return current


@dataclass(frozen=True)
class Config:
    discord_token: str = field(repr=False)
    events: EventsConfig
    channel_ids: frozenset[int]
    ignore_author_ids: frozenset[int]
    include_bots: bool

    @classmethod
    def from_env(cls, env):
        obsolete = [name for name in OBSOLETE_SETTINGS if name in env]
        if obsolete:
            LOG.warning("Ignoring obsolete settings: %s", ", ".join(obsolete))
        token = env.get("DISCORD_BOT_TOKEN", "").strip()
        if not token:
            raise ValueError("DISCORD_BOT_TOKEN is required")
        bots_key = filter_key(env, "INCLUDE_BOTS")
        include_bots = env.get(bots_key, "").strip().lower() or "true"
        if include_bots not in ("true", "false"):
            raise ValueError(f"{bots_key}: expected true or false")
        return cls(
            token, EventsConfig.from_env(env),
            read_ids(env, filter_key(env, "CHANNEL_IDS")),
            read_ids(env, filter_key(env, "IGNORE_AUTHOR_IDS")),
            include_bots == "true",
        )


def eligible(message, config, own_id):
    return (
        message.guild is not None
        and message.guild.id in config.events.guilds
        and (
            not config.channel_ids
            or message.channel.id in config.channel_ids
            or getattr(message.channel, "parent_id", None) in config.channel_ids
        )
        and own_id is not None
        and message.author.id != own_id
        and message.author.id not in config.ignore_author_ids
        and (config.include_bots or not (message.author.bot or message.webhook_id is not None))
        and message.type in (discord.MessageType.default, discord.MessageType.reply)
    )


class Bridge(discord.Client):
    def __init__(self, config):
        intents = discord.Intents.none()
        intents.guilds = True
        intents.guild_messages = True
        super().__init__(intents=intents, max_messages=None)
        self.config = config
        self.events = None
        self.queue = Backlog(maxsize=QUEUE_LIMIT)
        self.recent = set()
        self.order = deque()
        self.sender = None

    async def setup_hook(self):
        self.events = McpPublisher(self.config.events)
        self.sender = asyncio.create_task(self.deliver())

    async def close(self):
        if self.sender is not None:
            self.sender.cancel()
            await asyncio.gather(self.sender, return_exceptions=True)
        if self.events is not None:
            await self.events.close()
        await super().close()

    async def on_ready(self):
        LOG.info("Connected to Discord (bot ID %s)", self.user.id)

    async def on_message(self, message):
        if message.id in self.queue.pending or message.id in self.recent:
            return
        if not eligible(message, self.config, self.user.id if self.user else None):
            return
        metadata = event_metadata(message)
        try:
            self.queue.put_nowait(metadata)
        except asyncio.QueueFull:
            log_delivery_failure("queue full", metadata["data"])
            return

    async def deliver(self):
        while True:
            batch = await self.queue.get()
            delivered = False
            try:
                delivered = await batch.publish(self.events)
            except Exception:
                # Keep the sender running without logging exception text or URLs.
                log_delivery_failure("publisher error", batch.data)
            else:
                if delivered:
                    for item in batch.items:
                        message_id = int(item["data"]["message_id"])
                        self.recent.add(message_id)
                        self.order.append(message_id)
                        if len(self.order) > RECENT_LIMIT:
                            self.recent.remove(self.order.popleft())
                else:
                    log_delivery_failure("delivery failed", batch.data)
            self.queue.finish(batch, delivered)


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        config = Config.from_env(os.environ)
    except ValueError as exc:
        LOG.error("%s", exc)
        return 2
    try:
        Bridge(config).run(config.discord_token, log_handler=None)
    except discord.LoginFailure:
        LOG.error("Discord login failed; check DISCORD_BOT_TOKEN")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
