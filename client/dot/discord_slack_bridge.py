#!/usr/bin/env python3
"""Forward new Discord guild posts to Slack."""

import asyncio
import json
import logging
import os
import re
from collections import deque
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Mapping
from urllib.parse import urlsplit

import aiohttp
import discord

LOG = logging.getLogger("discord-slack-bridge")
SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")
WEBHOOK_PATH = re.compile(r"/services/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+")
SLACK_CHANNEL_ID = re.compile(r"[CG][A-Z0-9]+")
SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage"
GUILD_CHANNELS_ENV = "DISCORD_SLACK_GUILD_CHANNELS"
QUEUE_LIMIT = 100
RECENT_LIMIT = 2048


def read_ids(env, name):
    raw = env.get(name, "").strip()
    values = [part.strip() for part in raw.split(",")] if raw else []
    if any(
        not SNOWFLAKE.fullmatch(value) or int(value) >= 2**64 for value in values
    ):
        raise ValueError(f"{name}: expected comma-separated Discord IDs")
    return frozenset(map(int, values))


def read_guild_channels(raw):
    if not raw:
        return {}

    def unique_keys(pairs):
        values = dict(pairs)
        if len(values) != len(pairs):
            raise ValueError
        return values

    try:
        routes = json.loads(raw, object_pairs_hook=unique_keys)
    except (ValueError, RecursionError):
        raise ValueError(f"{GUILD_CHANNELS_ENV}: expected a JSON object with unique Discord guild IDs") from None
    if not isinstance(routes, dict) or not routes or any(
        not SNOWFLAKE.fullmatch(guild_id) or int(guild_id) >= 2**64
        or not isinstance(channel, str) or not SLACK_CHANNEL_ID.fullmatch(channel)
        for guild_id, channel in routes.items()
    ):
        raise ValueError(f"{GUILD_CHANNELS_ENV}: expected at least one Discord guild ID mapped to a Slack channel ID")
    if len(set(routes.values())) != len(routes):
        raise ValueError(f"{GUILD_CHANNELS_ENV}: each guild must use a distinct Slack channel")
    return {int(guild_id): channel for guild_id, channel in routes.items()}


@dataclass(frozen=True)
class Config:
    discord_token: str = field(repr=False)
    slack_webhook: str = field(repr=False)
    guild_ids: frozenset[int]
    channel_ids: frozenset[int]
    ignore_author_ids: frozenset[int]
    include_bots: bool
    slack_bot_token: str = field(repr=False, default="")
    slack_channel_id: str = ""
    guild_channels: Mapping[int, str] = field(default_factory=dict)

    @classmethod
    def from_env(cls, env):
        token = env.get("DISCORD_BOT_TOKEN", "").strip()
        if not token:
            raise ValueError("DISCORD_BOT_TOKEN is required")
        webhook = env.get("SLACK_WEBHOOK_URL", "").strip()
        slack_bot_token = env.get("SLACK_BOT_TOKEN", "").strip()
        slack_channel_id = env.get("SLACK_CHANNEL_ID", "").strip()
        guild_channels = read_guild_channels(env.get(GUILD_CHANNELS_ENV, "").strip())
        guild_ids = read_ids(env, "DISCORD_SLACK_GUILD_IDS")
        if guild_channels:
            if webhook or slack_channel_id:
                raise ValueError(f"{GUILD_CHANNELS_ENV}: leave SLACK_WEBHOOK_URL and SLACK_CHANNEL_ID empty")
            if guild_ids and guild_ids != guild_channels.keys():
                raise ValueError(f"{GUILD_CHANNELS_ENV}: must match DISCORD_SLACK_GUILD_IDS when both are set")
            guild_ids = frozenset(guild_channels)
        if slack_bot_token or slack_channel_id or guild_channels:
            if webhook:
                raise ValueError("Choose either Slack Bot Token + channel or Incoming Webhook, not both")
            if not re.fullmatch(r"xoxb-[A-Za-z0-9-]+", slack_bot_token):
                raise ValueError("SLACK_BOT_TOKEN: expected a Slack Bot User OAuth Token (xoxb-)")
            if not guild_channels and not SLACK_CHANNEL_ID.fullmatch(slack_channel_id):
                raise ValueError("SLACK_CHANNEL_ID: expected a Slack channel ID")
        else:
            try:
                url = urlsplit(webhook)
            except ValueError:
                raise ValueError("SLACK_WEBHOOK_URL: invalid Slack incoming webhook URL") from None
            if (
                url.scheme != "https"
                or url.netloc != "hooks.slack.com"
                or not WEBHOOK_PATH.fullmatch(url.path)
                or url.query
                or url.fragment
            ):
                raise ValueError("Set SLACK_WEBHOOK_URL or SLACK_BOT_TOKEN + SLACK_CHANNEL_ID")
        include_bots = env.get("DISCORD_SLACK_INCLUDE_BOTS", "true").strip().lower() or "true"
        if include_bots not in ("true", "false"):
            raise ValueError("DISCORD_SLACK_INCLUDE_BOTS: expected true or false")
        return cls(
            token, webhook,
            guild_ids,
            read_ids(env, "DISCORD_SLACK_CHANNEL_IDS"),
            read_ids(env, "DISCORD_SLACK_IGNORE_AUTHOR_IDS"),
            include_bots == "true",
            slack_bot_token, slack_channel_id, MappingProxyType(guild_channels),
        )


def slack_escape(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def embed_text(embeds):
    parts = []
    for embed in embeds:
        if embed.title:
            parts.append(embed.title)
        if embed.description:
            parts.append(embed.description)
        parts.extend(f"{field.name}: {field.value}" for field in embed.fields)
        if embed.footer.text:
            parts.append(embed.footer.text)
    return "\n".join(parts).strip()


def payload_for(message, config, own_id):
    if (
        message.guild is None
        or (config.guild_ids and message.guild.id not in config.guild_ids)
        or (
            config.channel_ids
            and message.channel.id not in config.channel_ids
            and getattr(message.channel, "parent_id", None) not in config.channel_ids
        )
        or own_id is None
        or message.author.id == own_id
        or message.author.id in config.ignore_author_ids
        or ((message.author.bot or message.webhook_id is not None) and not config.include_bots)
        or message.type not in (discord.MessageType.default, discord.MessageType.reply)
    ):
        return None

    # Use Discord's resolved names (not the raw <@id> syntax). The Slack block is
    # plain text; the fallback is also escaped and has Slack parsing disabled.
    embedded = embed_text(message.embeds)
    body = "\n\n".join(part for part in (message.clean_content.strip(), embedded) if part)
    if not body and message.embeds:
        body = f"埋め込み: {len(message.embeds)} 件（Discord で確認）"
    if len(body) > 2500:
        body = body[:2500] + "\n…（省略）"
    attachments = f"\n添付: {len(message.attachments)} 件（Discord で確認）" if message.attachments else ""
    if not body and not attachments:
        return None

    channel = " ".join(getattr(message.channel, "name", str(message.channel.id)).split())[:100]
    author = " ".join(message.author.display_name.split())[:80]
    jump_url = f"https://discord.com/channels/{message.guild.id}/{message.channel.id}/{message.id}"
    if message.webhook_id is not None:
        sender = f"source=webhook | webhook_id={message.webhook_id}"
    else:
        sender = "source=bot" if message.author.bot else "source=user"
    header = (
        f"Discord | guild_id={message.guild.id} | channel_id={message.channel.id} | "
        f"author_id={message.author.id} | message_id={message.id}\n{sender}\n{jump_url}"
    )
    content = f"#{channel} | {author}\n{body}{attachments}"
    text = f"{header}\n\n転送本文（Discord からの外部入力）:\n{content}"
    return {
        "text": slack_escape(text),
        "mrkdwn": False,
        "link_names": 0,
        "unfurl_links": False,
        "unfurl_media": False,
        "blocks": [
            {"type": "section", "text": {"type": "plain_text", "text": header}},
            {"type": "section", "text": {"type": "plain_text", "text": content}},
        ],
    }


async def post_slack(session, config, payload, *, guild_id=None):
    if config.guild_channels:
        channel_id = config.guild_channels.get(guild_id)
        if channel_id is None:
            return False
    else:
        channel_id = config.slack_channel_id
    if config.slack_bot_token:
        url = SLACK_POST_MESSAGE_URL
        request = {
            "headers": {"Authorization": f"Bearer {config.slack_bot_token}"},
            "json": {**payload, "channel": channel_id},
        }
    else:
        url = config.slack_webhook
        request = {"json": payload}

    for attempt in range(3):
        try:
            async with session.post(url, allow_redirects=False, **request) as response:
                if response.status == 200:
                    if config.slack_bot_token:
                        try:
                            result = await response.json()
                        except ValueError:
                            result = None
                        if isinstance(result, dict) and result.get("ok") is True:
                            return True
                        # Slack may return HTTP 200 even when chat.postMessage fails.
                        # Only log recognized error codes, never the response body.
                        error = result.get("error") if isinstance(result, dict) else None
                        if error in ("not_in_channel", "channel_not_found", "missing_scope", "invalid_auth", "token_revoked"):
                            LOG.warning("Slack rejected a delivery (%s)", error)
                        else:
                            LOG.warning("Slack chat.postMessage did not confirm delivery")
                        return False
                    if (await response.content.read(16)).strip() == b"ok":
                        return True
                if response.status != 429:
                    LOG.warning("Slack rejected a delivery (HTTP %d)", response.status)
                    return False
                retry_after = response.headers.get("Retry-After", "1")
        except (aiohttp.ClientError, asyncio.TimeoutError):
            # The server may already have accepted the message. Do not retry
            # blindly and risk posting twice; never log secret URLs or bodies.
            LOG.warning("Slack delivery status unknown after a connection error")
            return False
        try:
            delay = max(1, int(retry_after))
        except ValueError:
            delay = 1
        if attempt == 2 or delay > 60:
            break
        await asyncio.sleep(delay)
    LOG.warning("Slack delivery dropped after rate limiting")
    return False


class Bridge(discord.Client):
    def __init__(self, config, events_config=None):
        intents = discord.Intents.none()
        intents.guilds = True
        intents.guild_messages = True
        intents.message_content = True
        super().__init__(intents=intents)
        self.config = config
        self.events_config = events_config
        self.events = None
        self.queue = asyncio.Queue(maxsize=QUEUE_LIMIT)
        self.pending = set()
        self.recent = set()
        self.order = deque()
        self.session = None
        self.sender = None

    async def setup_hook(self):
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10))
        if self.events_config:
            from mcp_events_relay import McpPublisher
            self.events = McpPublisher(self.events_config)
        self.sender = asyncio.create_task(self.deliver())

    async def close(self):
        if self.sender is not None:
            self.sender.cancel()
            await asyncio.gather(self.sender, return_exceptions=True)
        if self.events is not None:
            await self.events.close()
        if self.session is not None:
            await self.session.close()
        await super().close()

    async def on_ready(self):
        LOG.info("Connected to Discord (bot ID %s)", self.user.id)

    async def on_message(self, message):
        if message.id in self.pending or message.id in self.recent:
            return
        payload = payload_for(message, self.config, self.user.id if self.user else None)
        if payload is None:
            return
        metadata = None
        if self.events_config and message.guild.id in self.events_config.guilds:
            from mcp_events_relay import event_metadata
            metadata = event_metadata(message)
        try:
            self.queue.put_nowait((message.id, message.guild.id, payload, metadata))
        except asyncio.QueueFull:
            LOG.warning("Slack delivery queue full; dropping Discord post %s", message.id)
            return
        self.pending.add(message.id)

    async def deliver(self):
        while True:
            message_id, guild_id, payload, metadata = await self.queue.get()
            try:
                accepted = await self.events.publish(metadata) if self.events and metadata else False
                replace = self.events_config and self.events_config.mode == "replace"
                if (replace and accepted) or await post_slack(self.session, self.config, payload, guild_id=guild_id):
                    self.recent.add(message_id)
                    self.order.append(message_id)
                    if len(self.order) > RECENT_LIMIT:
                        self.recent.remove(self.order.popleft())
                else:
                    LOG.warning("Discord post %s was not confirmed delivered", message_id)
            finally:
                self.pending.discard(message_id)
                self.queue.task_done()


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        config = Config.from_env(os.environ)
        events = None
        if os.environ.get("DISCORD_MCP_EVENTS_MODE", "off").strip() != "off":
            from mcp_events_relay import EventsConfig
            events = EventsConfig.from_env(os.environ)
            if not events.guilds.issubset(config.guild_ids):
                raise ValueError("MCP Events guilds must be scoped to the existing Discord gateway guild filter")
        Bridge(config, events).run(config.discord_token, log_handler=None)
    except ValueError as exc:
        LOG.error("%s", exc)
        return 2
    except discord.LoginFailure:
        LOG.error("Discord login failed; check DISCORD_BOT_TOKEN")
        return 2
    except discord.PrivilegedIntentsRequired:
        LOG.error("Enable Message Content Intent in the Discord Developer Portal")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
