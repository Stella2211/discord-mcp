import { timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadAgents, type AgentBinding } from "../agents";
import { snowflakeSchema } from "../tools/common";
import type { Window } from "./durable";

const timestamp = z.iso.datetime({ offset: true });
const envelope = z.strictObject({
  guild_id: snowflakeSchema,
  channel_id: snowflakeSchema,
  message_id: snowflakeSchema,
  sent_at: timestamp,
  is_mentioned: z.boolean(),
});
const input = z.strictObject({
  after: timestamp.optional(),
  before: timestamp.optional(),
  mentions_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(2048).optional(),
  position: z.string().max(2048).optional(),
});
const encoder = new TextEncoder();
const tokenPattern = /^[0-9a-f]{64}$/;

function tokenMap(env: Env): Map<string, string> {
  try {
    const parsed: unknown = JSON.parse(env.MCP_INBOX_RELAY_TOKENS ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const map = new Map<string, string>();
    const seen = new Set([env.MCP_EVENTS_RELAY_TOKEN]);
    for (const [agent, token] of Object.entries(parsed)) {
      if (typeof token !== "string" || !tokenPattern.test(token) || seen.has(token)) return new Map();
      seen.add(token);
      map.set(agent, token);
    }
    return map;
  } catch {
    return new Map();
  }
}
const scope = (agent: AgentBinding) => JSON.stringify([agent.id, agent.email]);
const hidden = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

export async function handleInbox(request: Request, env: Env, url: URL) {
  if (!env.DISCORD_INBOX || url.hostname !== env.MCP_HOST || url.search || request.method !== "POST") return hidden();
  const supplied = request.headers.get("authorization")?.slice(7);
  if (!supplied || !tokenPattern.test(supplied) || request.headers.get("authorization") !== "Bearer " + supplied) return hidden();
  const agents = loadAgents(env);
  if (agents.kind !== "agents") return hidden();

  const tokens = tokenMap(env);
  const actual = await crypto.subtle.digest("SHA-256", encoder.encode(supplied));
  let matched: AgentBinding | undefined;
  for (const agent of agents.agents) {
    const token = tokens.get(agent.id);
    if (!token || !agent.configured || !agent.allowedGuilds?.size || token === agent.token) continue;
    const expected = await crypto.subtle.digest("SHA-256", encoder.encode(token));
    if (timingSafeEqual(new Uint8Array(expected), new Uint8Array(actual))) matched = agent;
  }
  if (!matched) return hidden();

  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  let json: unknown;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    let body = "";
    let bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 4096) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(part.value, { stream: true });
    }
    json = JSON.parse(body + decoder.decode());
  } catch {
    return new Response(null, { status: 400 });
  }
  const result = envelope.safeParse(json);
  if (!result.success || Date.parse(result.data.sent_at) > Date.now() + 300_000) {
    return new Response(null, { status: 400 });
  }
  if (!matched.allowedGuilds!.has(result.data.guild_id)) return hidden();
  await env.DISCORD_INBOX.getByName(scope(matched)).insert(result.data);
  return new Response(null, { status: 204 });
}

type Token =
  | { kind: "page"; filter: Window; limit: number; positionAllowed: boolean }
  | { kind: "position"; high: number; mentions: boolean };

async function keyFor(secret: string, agent: AgentBinding) {
  // Domain-separate signatures from relay authentication and bind them to the OAuth account.
  return crypto.subtle.importKey("raw", encoder.encode(JSON.stringify(["discord-inbox/v1", secret, scope(agent)])),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function encode(key: CryptoKey, token: Token) {
  const payload = btoa(JSON.stringify(token));
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return payload + "." + btoa(String.fromCharCode(...new Uint8Array(signature)));
}

async function decode(key: CryptoKey, token: string): Promise<Token | undefined> {
  try {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined) return;
    if (!(await crypto.subtle.verify("HMAC", key, Uint8Array.from(atob(signature), (c) => c.charCodeAt(0)), encoder.encode(payload)))) return;
    return JSON.parse(atob(payload));
  } catch {
    return;
  }
}

export function registerInbox(server: McpServer, env: Env, agent?: AgentBinding) {
  if (!agent?.configured || !agent.allowedGuilds?.size || !env.DISCORD_INBOX) return;
  const secret = tokenMap(env).get(agent.id);
  if (!secret || secret === agent.token) return;
  const guilds = [...agent.allowedGuilds];
  const inbox = env.DISCORD_INBOX.getByName(scope(agent));
  server.registerTool("list_inbox_messages", {
    description: "Discord 受信箱のメタデータを読む。既定は直近5分。next_cursor で現在のページを読み切ってから position を保存し、次回は position だけで遅延到着を含む新規登録分を読む。before を指定した場合は position を返さない。本文は read_messages などで取得する。",
    inputSchema: input,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
    const key = await keyFor(secret, agent);
    const supplied = args.cursor ?? args.position;
    const token = supplied ? await decode(key, supplied) : undefined;
    if ((args.cursor !== undefined || args.position !== undefined)
      && (!token || args.after !== undefined || args.before !== undefined ||
        args.mentions_only !== undefined || args.limit !== undefined ||
        (args.cursor !== undefined && args.position !== undefined) ||
        token.kind !== (args.cursor !== undefined ? "page" : "position"))) {
      return error("無効なカーソル、またはカーソルと他の条件が同時に指定されています。");
    }
    const before = args.before === undefined ? Date.now() : Date.parse(args.before);
    const after = args.after === undefined ? before - 300_000 : Date.parse(args.after);
    if (!Number.isFinite(after) || !Number.isFinite(before) || after >= before) {
      return error("after は before より前の時刻を指定してください。");
    }
    const filter = token?.kind === "page" ? token.filter : {
      after, before, mentions: token?.mentions ?? args.mentions_only ?? false,
      resume: token?.high,
    };
    const limit = token?.kind === "page" ? token.limit : (args.limit ?? 100);
    const page = await inbox.list(filter, guilds, limit);
    const positionAllowed = token?.kind === "page" ? token.positionAllowed === true : args.before === undefined;
    const next = page.last && await encode(key, { kind: "page", limit, positionAllowed,
      filter: { ...filter, high: page.high, last: page.last } });
    const position = !next && positionAllowed
      ? await encode(key, { kind: "position", high: page.high, mentions: filter.mentions })
      : null;
    const data = {
      messages: page.messages,
      after: filter.resume === undefined ? new Date(filter.after).toISOString() : null,
      before: filter.resume === undefined ? new Date(filter.before).toISOString() : null,
      order: filter.resume === undefined ? "sent_at" : "insertion",
      mentions_only: filter.mentions,
      next_cursor: next ?? null,
      position,
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
  });
}
