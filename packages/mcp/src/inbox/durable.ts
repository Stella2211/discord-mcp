import { DurableObject } from "cloudflare:workers";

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

type Row = {
  guild_id: string; channel_id: string; message_id: string; sent_at: number;
  is_mentioned: number; seq: number;
};

// A separate instance belongs to each authenticated account.
export class DiscordInbox extends DurableObject<Env> {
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
    this.sql.exec(
      "INSERT OR IGNORE INTO inbox (message_id, guild_id, channel_id, sent_at, is_mentioned) VALUES (?, ?, ?, ?, ?)",
      message.message_id, message.guild_id, message.channel_id, sent, Number(message.is_mentioned),
    );
    await this.schedulePrune();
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

  list(filter: Omit<Window, "high"> & { high?: number }, guilds: string[], limit: number) {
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
