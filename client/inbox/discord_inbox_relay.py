#!/usr/bin/env python3
"""Forward Discord guild message metadata to the account's MCP inbox."""

import asyncio
import logging
import os
import re
from dataclasses import dataclass, field
from urllib.parse import urlsplit

import aiohttp
import discord

LOG = logging.getLogger("discord-inbox-relay")

SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")
DNS_NAME = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}")


def read_ids(env, name):
    raw = env.get(name, "").strip()
    values = [part.strip() for part in raw.split(",")] if raw else []
    if any(
        not SNOWFLAKE.fullmatch(value) or int(value) >= 2**64 for value in values
    ):
        raise ValueError(f"{name}: expected comma-separated Discord IDs")
    return frozenset(map(int, values))


@dataclass(frozen=True)
class Config:
    url: str
    guilds: frozenset[int]
    bot_token: str = field(repr=False)
    relay_token: str = field(repr=False)
    access_id: str = field(repr=False)
    access_secret: str = field(repr=False)

    @classmethod
    def from_env(cls, env):
        url = env.get("DISCORD_MCP_INBOX_URL", "")
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https" or not parsed.hostname or not DNS_NAME.fullmatch(parsed.hostname)
            or parsed.netloc != parsed.hostname or parsed.path != "/events/inbox"
            or parsed.query or parsed.fragment or any(ord(ch) <= 32 or ord(ch) >= 127 for ch in url)
        ):
            raise ValueError("DISCORD_MCP_INBOX_URL must be the exact HTTPS inbox URL")
        guilds = read_ids(env, "DISCORD_MCP_INBOX_GUILD_IDS")
        if not guilds:
            raise ValueError("DISCORD_MCP_INBOX_GUILD_IDS must explicitly list allowed guilds")
        token = env.get("DISCORD_MCP_INBOX_TOKEN", "").strip()
        if not re.fullmatch(r"[a-f0-9]{64}", token):
            raise ValueError("DISCORD_MCP_INBOX_TOKEN must be a 32-byte hex token")
        bot_token = env.get("DISCORD_BOT_TOKEN", "").strip()
        if not bot_token:
            raise ValueError("DISCORD_BOT_TOKEN is required")
        access_id = env.get("DISCORD_MCP_INBOX_ACCESS_ID", "").strip()
        access_secret = env.get("DISCORD_MCP_INBOX_ACCESS_SECRET", "").strip()
        if bool(access_id) != bool(access_secret):
            raise ValueError("Both Cloudflare Access service credentials are required when used")
        return cls(url, guilds, bot_token, token, access_id, access_secret)


def metadata(message, bot_id, guilds):
    """Return metadata and an optional same-guild unresolved reply target."""
    if message.guild is None or message.guild.id not in guilds or message.author.id == bot_id:
        return None
    mentioned = any(user.id == bot_id for user in message.mentions)
    lookup = None
    ref = message.reference
    if not mentioned and message.type is discord.MessageType.reply and ref is not None and ref.message_id:
        if ref.guild_id is None or ref.guild_id == message.guild.id:
            resolved = ref.resolved or ref.cached_message
            if resolved is None:
                lookup = (ref.channel_id, ref.message_id)
            elif not isinstance(resolved, discord.DeletedReferencedMessage):
                mentioned = resolved.author.id == bot_id
    return {
        "guild_id": str(message.guild.id),
        "channel_id": str(message.channel.id),
        "message_id": str(message.id),
        "sent_at": message.created_at.isoformat(),
        "is_mentioned": mentioned,
    }, lookup


async def confirm_reply(client, payload, lookup, bot_id):
    if lookup is None:
        return
    channel_id, message_id = lookup
    try:
        async with asyncio.timeout(2):
            target = await client.get_partial_messageable(
                channel_id, guild_id=int(payload["guild_id"])
            ).fetch_message(message_id)
        payload["is_mentioned"] = target.author.id == bot_id
    except (discord.HTTPException, aiohttp.ClientError, OSError):
        pass


async def send(session, url, payload):
    for attempt in range(3):
        delay = 0.5 * (attempt + 1)
        try:
            async with session.post(url, json=payload, allow_redirects=False) as response:
                if response.status == 204:
                    return
                if attempt == 2 or (response.status != 429 and not 500 <= response.status < 600):
                    LOG.warning("Inbox rejected metadata: HTTP %s", response.status)
                    return
                retry_after = response.headers.get("Retry-After", "")
                if retry_after.isascii() and retry_after.isdecimal():
                    delay = min(float(retry_after), 2)
        except (aiohttp.ClientError, OSError):
            if attempt == 2:
                LOG.warning("Inbox delivery failed")
                return
        await asyncio.sleep(delay)


class InboxRelay(discord.Client):
    def __init__(self, config):
        intents = discord.Intents.none()
        intents.guilds = True
        intents.guild_messages = True
        super().__init__(intents=intents, max_messages=None)
        self.config = config
        self.queue = asyncio.Queue(maxsize=100)
        self.session = None
        self.sender = None

    async def setup_hook(self):
        headers = {"Authorization": f"Bearer {self.config.relay_token}"}
        if self.config.access_id:
            headers["CF-Access-Client-Id"] = self.config.access_id
            headers["CF-Access-Client-Secret"] = self.config.access_secret
        self.session = aiohttp.ClientSession(
            headers=headers, timeout=aiohttp.ClientTimeout(total=5), trust_env=False,
        )
        self.sender = asyncio.create_task(self.deliver())

    async def on_message(self, message):
        if self.user is None:
            return
        record = metadata(message, self.user.id, self.config.guilds)
        if record is not None:
            try:
                self.queue.put_nowait((*record, self.user.id))
            except asyncio.QueueFull:
                LOG.warning("Inbox relay queue full; skipping metadata")

    async def deliver(self):
        while True:
            payload, lookup, bot_id = await self.queue.get()
            try:
                await confirm_reply(self, payload, lookup, bot_id)
                await send(self.session, self.config.url, payload)
            finally:
                self.queue.task_done()

    async def close(self):
        if self.sender is not None:
            self.sender.cancel()
            await asyncio.gather(self.sender, return_exceptions=True)
        if self.session is not None:
            await self.session.close()
        await super().close()


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        config = Config.from_env(os.environ)
        InboxRelay(config).run(config.bot_token, log_handler=None)
    except ValueError as exc:
        LOG.error("%s", exc)
        return 2
    except discord.LoginFailure:
        LOG.error("Discord login failed; check DISCORD_BOT_TOKEN")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
