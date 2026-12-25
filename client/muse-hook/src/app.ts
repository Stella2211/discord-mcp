import { Hono } from "hono";
import { getConnInfo } from "@hono/bun";
import type { Context } from "hono";
import { loadState, saveState, type WakeState } from "./state";

export interface WakeApiOptions {
  statePath: string;
  now?: () => Date;
  // テストで接続元アドレスを差し替えられるようにする。
  remoteAddress?: (c: Context) => string | undefined;
}

// Discord の Snowflake は数字だけの文字列。
const SNOWFLAKE = /^[0-9]{1,32}$/;

export function isLocalAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function defaultRemoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

// GET /latest は公開してよい情報（ID 類だけ）を返し、
// POST /notify は同一ホスト上の通知スクリプトからしか受け付けない。
// サーバーを Tailscale IP にバインドしても、書き込みは localhost 以外から
// 到達できない、という二重の絞り込みにする。
export function createApp(opts: WakeApiOptions) {
  const now = opts.now ?? (() => new Date());
  const remoteAddress = opts.remoteAddress ?? defaultRemoteAddress;
  const app = new Hono();

  app.get("/latest", (c) => {
    const state = loadState(opts.statePath);
    if (!state) {
      return c.json({ message_id: null, channel_id: null, guild_id: null, detected_at: null });
    }
    return c.json(state);
  });

  app.post("/notify", async (c) => {
    if (!isLocalAddress(remoteAddress(c))) {
      return c.json({ error: "forbidden" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const b = (body ?? {}) as Record<string, unknown>;
    for (const field of ["message_id", "channel_id", "guild_id"] as const) {
      const v = b[field];
      if (typeof v !== "string" || !SNOWFLAKE.test(v)) {
        return c.json({ error: `invalid ${field}` }, 400);
      }
    }
    const state: WakeState = {
      message_id: b.message_id as string,
      channel_id: b.channel_id as string,
      guild_id: b.guild_id as string,
      detected_at: now().toISOString(),
    };
    saveState(opts.statePath, state);
    return c.json({ ok: true });
  });

  return app;
}
