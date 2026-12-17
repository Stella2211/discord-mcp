import { DurableObject } from "cloudflare:workers";

export const MAX_WAIT_SECONDS = 600;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type InboxMessage = {
  guild_id: string;
  channel_id: string;
  message_id: string;
  sent_at: string;
  is_mentioned: boolean;
};

export type Window = {
  after: number;
  before: number;
  mentions: boolean;
  high: number;
  resume?: number;
  last?: { time: number; id: string; seq: number };
};

type Filter = Omit<Window, "high"> & { high?: number };

export type InboxPage = { high: number; last?: Window["last"]; messages: InboxMessage[] };

type WaitRequest = {
  filter: Filter;
  guilds: string[];
  limit: number;
  waitSeconds: number;
};

type Waiter = {
  id: string | null;
  cancelled: boolean;
  filter?: Pick<WaitRequest, "guilds"> & { mentions: boolean };
  finish?: (aborted?: boolean) => void;
};

type Row = {
  guild_id: string; channel_id: string; message_id: string; sent_at: number;
  is_mentioned: number; seq: number;
};

// A separate instance belongs to each authenticated account.
export class DiscordInbox extends DurableObject<Env> {
  private waiter?: Waiter;

  private get sql() { return this.ctx.storage.sql; }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE,
      guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      sent_at INTEGER NOT NULL, is_mentioned INTEGER NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS inbox_time ON inbox(sent_at, message_id)");
  }

  async insert(message: InboxMessage) {
    const sent = Date.parse(message.sent_at);
    if (sent <= Date.now() - RETENTION_MS) return;
    const inserted = this.sql.exec(
      "INSERT OR IGNORE INTO inbox (message_id, guild_id, channel_id, sent_at, is_mentioned) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      message.message_id, message.guild_id, message.channel_id, sent, Number(message.is_mentioned),
    ).toArray().length > 0;
    const waiter = this.waiter;
    if (inserted && waiter?.filter?.guilds.includes(message.guild_id) &&
      (!waiter.filter.mentions || message.is_mentioned)) waiter.finish?.();
    await this.schedulePrune();
  }

  cancelWait(id: string) {
    if (this.waiter?.id !== id) return;
    this.waiter.cancelled = true;
    this.waiter.finish?.(true);
  }

  override async fetch(request: Request): Promise<Response> {
    // Only called by the Worker on its private binding, after authorization and query validation.
    if (this.waiter) return new Response(null, { status: 429 });
    // Reserve the ID before awaiting the body so a cancellation on the same stub can find it.
    const waiter: Waiter = { id: request.headers.get("X-Wait-Id"), cancelled: false };
    this.waiter = waiter;
    try {
      const { filter, guilds, limit, waitSeconds } = await request.json<WaitRequest>();
      const current = this.list(filter, guilds, limit);
      if (waiter.cancelled || request.signal.aborted) return new Response(null, { status: 499 });
      if (current.messages.length || waitSeconds === 0) return Response.json(current);

      // No await between reading the high-water mark and installing the waiter.
      const resume = { ...filter, resume: current.high };
      const aborted = await new Promise<boolean>((resolve) => {
        const abort = () => finish(true);
        const finish = (aborted = false) => {
          clearTimeout(timer);
          request.signal.removeEventListener("abort", abort);
          resolve(aborted);
        };
        const timer = setTimeout(finish, waitSeconds * 1000);
        waiter.filter = { mentions: filter.mentions, guilds };
        waiter.finish = finish;
        request.signal.addEventListener("abort", abort, { once: true });
      });
      if (aborted || waiter.cancelled) return new Response(null, { status: 499 });
      return Response.json(this.list(resume, guilds, limit));
    } finally {
      this.waiter = undefined;
    }
  }

  override async alarm() {
    this.sql.exec("DELETE FROM inbox WHERE sent_at <= ?", Date.now() - RETENTION_MS);
    await this.schedulePrune();
  }

  private async schedulePrune() {
    const earliest = this.sql.exec<{ sent_at: number | null }>("SELECT min(sent_at) AS sent_at FROM inbox").one().sent_at;
    if (earliest === null) return;
    const next = earliest + RETENTION_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  list(filter: Filter, guilds: string[], limit: number): InboxPage {
    const high = filter.high ?? (this.sql.exec<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'inbox'",
    ).toArray()[0]?.seq ?? 0);
    const { after, before, mentions, resume, last } = filter;
    const rows = this.sql.exec<Row>(`SELECT seq, guild_id, channel_id, message_id, sent_at, is_mentioned
      FROM inbox WHERE seq <= ? AND sent_at > ?
      AND guild_id IN (SELECT value FROM json_each(?))
      AND (? = 0 OR is_mentioned = 1)
      ${resume === undefined
        ? "AND sent_at >= ? AND sent_at < ? AND (sent_at, message_id) > (?, ?) ORDER BY sent_at, message_id"
        : "AND seq > ? ORDER BY seq"} LIMIT ?`,
      high, Date.now() - RETENTION_MS, JSON.stringify(guilds), Number(mentions),
      ...(resume === undefined ? [after, before, last?.time ?? after, last?.id ?? ""] : [last?.seq ?? resume]),
      limit + 1,
    ).toArray();
    const lastRow = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      high,
      last: lastRow && { seq: lastRow.seq, time: lastRow.sent_at, id: lastRow.message_id },
      messages: rows.slice(0, limit).map(({ seq: _seq, sent_at, is_mentioned, ...ids }) => ({
        ...ids, sent_at: new Date(sent_at).toISOString(), is_mentioned: Boolean(is_mentioned),
      })),
    };
  }
}
