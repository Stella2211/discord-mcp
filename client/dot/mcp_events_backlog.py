"""Bounded Dot delivery queue and subscription-scoped backlog summaries."""

import asyncio
from dataclasses import dataclass

AGGREGATE_AT = 10
RETRY_SECONDS = 5
LOOKUP_CONCURRENCY = 4
MAX_SUBSCRIPTIONS = 16


@dataclass
class Batch:
    items: list[dict]
    retry_ids: set[str] | None = None

    @property
    def data(self):
        return self.items[0]["data"]

    async def publish(self, publisher):
        if len(self.items) == 1:
            return await publisher.publish(self.items[0])

        jobs = await backlog_jobs(self.items, publisher.exchange)
        if jobs is None:
            return False
        if self.retry_ids is not None:
            # Resolve subscriptions again: never cache callback credentials or
            # deliver to a subscription that has expired or been removed.
            jobs = {sub: job for sub, job in jobs.items() if sub in self.retry_ids}
            if not jobs:
                return True
        elif not jobs:
            return False

        results = await asyncio.gather(
            *(publisher.deliver_job(job, data) for job, data in jobs.values()), return_exceptions=True,
        )
        failed = {sub for sub, result in zip(jobs, results) if result is not True}
        if failed and (self.retry_ids is not None or len(failed) < len(jobs)):
            self.retry_ids = failed
        return not failed


class Backlog:
    """One sender takes snapshots; queued, in-flight and retrying IDs share the limit."""

    def __init__(self, maxsize):
        self.maxsize = maxsize
        self.pending = {}
        self.retries = {}
        self.changed = asyncio.Event()
        self.idle = asyncio.Event()
        self.idle.set()

    def put_nowait(self, metadata):
        if len(self.pending) >= self.maxsize:
            raise asyncio.QueueFull
        self.pending[int(metadata["data"]["message_id"])] = metadata
        self.idle.clear()
        self.changed.set()

    async def join(self):
        await self.idle.wait()

    async def get(self):
        loop = asyncio.get_running_loop()
        while True:
            now = loop.time()
            for item in self.pending.values():
                guild = item["data"]["guild_id"]
                retry_at, snapshot = self.retries.get(guild, (0, None))
                if retry_at > now:
                    continue
                if snapshot is not None:
                    return snapshot
                group = [m for m in self.pending.values() if m["data"]["guild_id"] == guild]
                return Batch(group if len(group) >= AGGREGATE_AT else [item])

            # A failing guild must not stall ready messages from another guild.
            self.changed.clear()
            timeout = min(at for at, _ in self.retries.values()) - now if self.retries else None
            try:
                await asyncio.wait_for(self.changed.wait(), timeout)
            except asyncio.TimeoutError:
                pass

    def finish(self, batch, delivered):
        guild = batch.data["guild_id"]
        if not delivered and len(batch.items) > 1:
            # Merge arrivals on total failure. After partial success, retry only
            # the failed recipients of the snapshot, then process new arrivals.
            retry_at = asyncio.get_running_loop().time() + RETRY_SECONDS
            self.retries[guild] = (retry_at, batch if batch.retry_ids else None)
            return
        self.retries.pop(guild, None)
        for item in batch.items:
            del self.pending[int(item["data"]["message_id"])]
        if not self.pending:
            self.idle.set()


def omitted_summary(omitted):
    channels = {}
    for data in omitted:
        channel = data["channel_id"]
        entry = channels.setdefault(channel, {
            "channel_id": channel, "count": 0, "oldest_message_id": data["message_id"],
        })
        entry["count"] += 1
        entry["oldest_message_id"] = min(entry["oldest_message_id"], data["message_id"], key=int)
    return {"omitted_count": len(omitted), "channels": list(channels.values())}


def valid_job(job, data):
    if not isinstance(job, dict) or not all(isinstance(job.get(k), str) for k in ("id", "url", "secret")):
        return False
    event = job.get("event")
    return (
        isinstance(event, dict) and event.get("data") == data
        and event.get("eventId") == f"discord-{data['guild_id']}-{data['message_id']}"
    )


async def backlog_jobs(batch, exchange):
    """Resolve each distinct channel through the broker before signing any callbacks.

    The broker matches the channel and its parent, not the whole backlog. A
    subscription sees only messages from the lookups that returned its job.
    """
    channels = {}
    for item in sorted(batch, key=lambda m: int(m["data"]["message_id"]), reverse=True):
        data = item["data"]
        channels.setdefault((data["channel_id"], data.get("parent_channel_id")), []).append(item)

    # Newest first, so the first job for a subscription has its latest event ID.
    targets = {}
    groups = list(channels.values())
    for start in range(0, len(groups), LOOKUP_CONCURRENCY):
        chunk = groups[start:start + LOOKUP_CONCURRENCY]
        replies = await asyncio.gather(*(exchange(group[0]) for group in chunk), return_exceptions=True)
        for group, reply in zip(chunk, replies):
            jobs = reply.get("jobs") if isinstance(reply, dict) else None
            if not isinstance(jobs, list) or len(jobs) > MAX_SUBSCRIPTIONS:
                return None
            seen = set()
            for job in jobs:
                if not valid_job(job, group[0]["data"]) or job["id"] in seen:
                    return None
                seen.add(job["id"])
                first, matching = targets.setdefault(job["id"], (job, []))
                if len(targets) > MAX_SUBSCRIPTIONS or first["url"] != job["url"] or first["secret"] != job["secret"]:
                    return None
                matching.extend(item["data"] for item in group)

    deliveries = {}
    for sub, (job, matching) in targets.items():
        data = matching[0]
        if len(matching) > 1:
            data = {**data, "backlog": omitted_summary(matching[1:])}
            job = {**job, "event": {**job["event"], "data": data}}
        deliveries[sub] = (job, data)
    return deliveries
