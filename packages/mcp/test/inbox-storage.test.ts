import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected ctx: DurableObjectState) {}
  },
}));
const { DiscordInbox, RETENTION_MS } = await import("../src/inbox/durable");

test("SQLite inbox: inclusive start, exclusive end, mention filter, stable pages and delayed inserts", async () => {
  const db = new Database(":memory:");
  try {
    let alarmAt: number | null = null;
    const store = new DiscordInbox({ storage: {
      sql: { exec: (query: string, ...params: (string | number)[]) => {
        const rows = db.query(query).all(...params);
        return { one: () => rows[0], toArray: () => rows };
      } },
      getAlarm: async () => alarmAt,
      setAlarm: async (time: number) => { alarmAt = time; },
    } } as unknown as DurableObjectState, {} as Env);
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
    expect<number | null>(alarmAt).toBe(after + RETENTION_MS);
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
    alarmAt = null;
    await store.alarm();
    expect(db.query("SELECT seq FROM inbox WHERE message_id = ?").get(id(1))).toBeNull();
  } finally {
    db.close();
  }
});
