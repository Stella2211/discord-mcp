#!/usr/bin/env python3
"""Forward new posts from explicitly selected Discord channels to Slack."""

import asyncio
import logging
import os
import re
from collections import deque
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import aiohttp
import discord

LOG = logging.getLogger("discord-slack-bridge")
SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")
WEBHOOK_PATH = re.compile(r"/services/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+")
QUEUE_LIMIT = 100
RECENT_LIMIT = 2048


def read_ids(env, name, *, required=True):
    raw = env.get(name, "").strip()
    values = [part.strip() for part in raw.split(",")] if raw else []
    if (required and not values) or any(
        not SNOWFLAKE.fullmatch(value) or int(value) >= 2**64 for value in values
    ):
        raise ValueError(f"{name}: expected comma-separated Discord IDs")
    return frozenset(map(int, values))


@dataclass(frozen=True)
class Config:
    discord_token: str = field(repr=False)
    slack_webhook: str = field(repr=False)
    guild_ids: frozenset[int]
    channel_ids: frozenset[int]
    allowed_bot_ids: frozenset[int]

    @classmethod
    def from_env(cls, env):
        token = env.get("DISCORD_BOT_TOKEN", "").strip()
        if not token:
            raise ValueError("DISCORD_BOT_TOKEN is required")
        webhook = env.get("SLACK_WEBHOOK_URL", "").strip()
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
            raise ValueError("SLACK_WEBHOOK_URL: expected an https://hooks.slack.com/services/ URL")
        return cls(
            token, webhook,
            read_ids(env, "DISCORD_SLACK_GUILD_IDS"),
            read_ids(env, "DISCORD_SLACK_CHANNEL_IDS"),
            read_ids(env, "DISCORD_SLACK_ALLOWED_BOT_IDS", required=False),
        )


def slack_escape(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def payload_for(message, config, own_id):
    if (
        message.guild is None
        or message.guild.id not in config.guild_ids
        or message.channel.id not in config.channel_ids
        or own_id is None
        or message.author.id == own_id
        or message.webhook_id is not None
        or (message.author.bot and message.author.id not in config.allowed_bot_ids)
        or message.type not in (discord.MessageType.default, discord.MessageType.reply)
    ):
        return None

    # Use Discord's resolved names (not the raw <@id> syntax). The Slack block is
    # plain text; the fallback is also escaped and has Slack parsing disabled.
    body = message.clean_content.strip()
    if len(body) > 2500:
        body = body[:2500] + "\n…（省略）"
    attachments = f"\n添付: {len(message.attachments)} 件（Discord で確認）" if message.attachments else ""
    if not body and not attachments:
        return None

    channel = " ".join(message.channel.name.split())[:100]
    author = " ".join(message.author.display_name.split())[:80]
    jump_url = f"https://discord.com/channels/{message.guild.id}/{message.channel.id}/{message.id}"
    header = (
        f"Discord | guild_id={message.guild.id} | channel_id={message.channel.id} | "
        f"author_id={message.author.id} | message_id={message.id}\n{jump_url}"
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


async def post_slack(session, url, payload):
    for attempt in range(3):
        try:
            async with session.post(url, json=payload, allow_redirects=False) as response:
                if response.status == 200 and (await response.content.read(16)).strip() == b"ok":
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
    def __init__(self, config):
        intents = discord.Intents.none()
        intents.guilds = True
        intents.guild_messages = True
        intents.message_content = True
        super().__init__(intents=intents)
        self.config = config
        self.queue = asyncio.Queue(maxsize=QUEUE_LIMIT)
        self.pending = set()
        self.recent = set()
        self.order = deque()
        self.session = None
        self.sender = None

    async def setup_hook(self):
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10))
        self.sender = asyncio.create_task(self.deliver())

    async def close(self):
        if self.sender is not None:
            self.sender.cancel()
            await asyncio.gather(self.sender, return_exceptions=True)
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
        try:
            self.queue.put_nowait((message.id, payload))
        except asyncio.QueueFull:
            LOG.warning("Slack delivery queue full; dropping Discord post %s", message.id)
            return
        self.pending.add(message.id)

    async def deliver(self):
        while True:
            message_id, payload = await self.queue.get()
            try:
                if await post_slack(self.session, self.config.slack_webhook, payload):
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
        Bridge(config).run(config.discord_token, log_handler=None)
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
