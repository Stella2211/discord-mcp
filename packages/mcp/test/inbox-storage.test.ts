import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import type { InboxPage } from "../src/inbox/durable";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected ctx: DurableObjectState) {}
  },
}));
const { DiscordInbox, RETENTION_MS } = await import("../src/inbox/durable");

function createInbox(db: Database) {
  let alarmAt: number | null = null;
  const store = new DiscordInbox({ storage: {
    sql: { exec: (query: string, ...params: (string | number)[]) => {
      const rows = db.query(query).all(...params);
      return { one: () => rows[0], toArray: () => rows };
    } },
    getAlarm: async () => alarmAt,
    setAlarm: async (time: number) => { alarmAt = time; },
  } } as unknown as DurableObjectState, {} as Env);
  return { store, alarm: () => alarmAt, clearAlarm: () => { alarmAt = null; } };
}

test("SQLite inbox: inclusive start, exclusive end, mention filter, stable pages and delayed inserts", async () => {
  const db = new Database(":memory:");
  try {
    const { store, alarm, clearAlarm } = createInbox(db);
    const now = Date.now() - 10;
    const after = now - 5 * 60_000;
    const guild = "100000000000000001";
    const other = "100000000000000002";
    const id = (n: number) => "30000000000000000" + n;
    const insert = (n: number, sent: number, mention = false, g = guild) => store.insert({
      guild_id: g, channel_id: "200000000000000001", message_id: id(n),
      sent_at: new Date(sent).toISOString(), is_mentioned: mention,
    });
    await insert(1, after);
    await insert(2, after, true);
    await insert(2, after, true);
    await insert(3, now, true);
    await insert(4, after, true, other);
    await insert(5, now - RETENTION_MS - 5_000);
    expect(alarm()).toBe(after + RETENTION_MS);
    const range = { after, before: now, mentions: false };
    expect(store.list({ ...range, mentions: true }, [guild], 100).messages.map((x) => x.message_id)).toEqual([id(2)]);
    const page = store.list(range, [guild], 1);
    expect(page.messages.map((x) => x.message_id)).toEqual([id(1)]);
    await insert(6, after - 1);
    await insert(7, after + 1);
    const next = store.list({ ...range, high: page.high, last: page.last }, [guild], 1);
    expect(next.messages.map((x) => x.message_id)).toEqual([id(2)]);
    expect(next.last).toBeUndefined();
    const follow = store.list({ ...range, resume: next.high }, [guild], 100);
    expect(follow.messages.map((x) => x.message_id)).toEqual([id(6), id(7)]);
    expect(store.list({ ...range, resume: follow.high }, [guild], 100).messages).toEqual([]);
    db.query("UPDATE inbox SET sent_at = ? WHERE message_id = ?").run(now - RETENTION_MS - 5_000, id(1));
    clearAlarm();
    await store.alarm();
    expect(db.query("SELECT seq FROM inbox WHERE message_id = ?").get(id(1))).toBeNull();
  } finally {
    db.close();
  }
});


test("wait: one slot, filtered wake, reconnect race, timeout and cancellation", async () => {
  const db = new Database(":memory:");
  try {
    const { store } = createInbox(db);
    const guild = "100000000000000001";
    const other = "100000000000000002";
    const now = Date.now();
    const id = (n: number) => "30000000000000000" + n;
    const insert = (n: number, mention = true, g = guild, sent = now - 60_000) => store.insert({
      guild_id: g, channel_id: "200000000000000001", message_id: id(n),
      sent_at: new Date(sent).toISOString(), is_mentioned: mention,
    });
    const filter = { after: now - 300_000, before: now, mentions: true };
    const wait = (resume: number, signal?: AbortSignal, waitSeconds = 5, id = "wait") => store.fetch(new Request(
      "https://inbox.internal/wait", { method: "POST", signal, headers: { "X-Wait-Id": id }, body: JSON.stringify({
        filter: { ...filter, resume }, guilds: [guild], limit: 10, waitSeconds,
      }) },
    ));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const first = wait(0);
    await tick();
    expect((await wait(0)).status).toBe(429);
    await insert(1, false);
    await insert(2, true, other);
    await insert(3, true, guild, now - RETENTION_MS - 10_000);
    await insert(1, true); // Duplicate: still no matching insert.
    expect((await wait(0)).status).toBe(429);
    await insert(4);
    const firstPage = await (await first).json<InboxPage>();
    expect(firstPage.messages.map((m: { message_id: string }) => m.message_id)).toEqual([id(4)]);

    await insert(5, true, guild, now - 600_000);
    const recovered = await (await wait(firstPage.high)).json<InboxPage>();
    expect(recovered.messages.map((m: { message_id: string }) => m.message_id)).toEqual([id(5)]);

    const controller = new AbortController();
    const aborted = wait(recovered.high, controller.signal);
    await tick();
    expect((await wait(recovered.high)).status).toBe(429);
    controller.abort();
    expect((await aborted).status).toBe(499);

    const cancelled = wait(recovered.high, undefined, 5, "cancel-me");
    store.cancelWait("unrelated");
    expect((await wait(recovered.high)).status).toBe(429);
    store.cancelWait("cancel-me");
    expect((await cancelled).status).toBe(499);

    const timeout = wait(recovered.high, undefined, 1);
    await tick();
    await insert(6, false);
    const empty = await (await timeout).json<InboxPage>();
    expect(empty.messages).toEqual([]);
    expect(empty.high).toBeGreaterThan(recovered.high);
    const next = wait(empty.high);
    await tick();
    await insert(7);
    expect((await (await next).json<InboxPage>()).messages.at(0)?.message_id).toBe(id(7));
  } finally {
    db.close();
  }
});
