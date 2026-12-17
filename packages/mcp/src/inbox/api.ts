import { timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadAgents, type AgentBinding } from "../agents";
import { snowflakeSchema } from "../tools/common";
import type { InboxPage, Window } from "./durable";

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

function tokenMap(env: Env, raw = env.MCP_INBOX_RELAY_TOKENS, reserved: Iterable<string | undefined> = []): Map<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const map = new Map<string, string>();
    const seen = new Set([env.MCP_EVENTS_RELAY_TOKEN, ...reserved]);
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
  const agents = loadAgents(env);
  if (agents.kind !== "agents") return hidden();
  const matched = await authenticate(request, agents.agents, tokenMap(env));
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

async function authenticate(request: Request, agents: AgentBinding[], tokens: Map<string, string>) {
  const header = request.headers.get("authorization");
  const supplied = header?.slice(7);
  if (!supplied || !tokenPattern.test(supplied) || header !== "Bearer " + supplied) return;
  const actual = await crypto.subtle.digest("SHA-256", encoder.encode(supplied));
  let matched: AgentBinding | undefined;
  for (const agent of agents) {
    const token = tokens.get(agent.id);
    if (!token || !agent.configured || !agent.allowedGuilds?.size || token === agent.token) continue;
    const expected = await crypto.subtle.digest("SHA-256", encoder.encode(token));
    if (timingSafeEqual(new Uint8Array(expected), new Uint8Array(actual))) matched = agent;
  }
  return matched;
}

const MAX_WAIT_SECONDS = 600;
const waitQuery = z.strictObject({
  wait_seconds: z.string().regex(/^(0|[1-9][0-9]{0,2})$/).transform(Number).pipe(z.number().max(MAX_WAIT_SECONDS)).optional(),
  mentions_only: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  position: z.string().min(1).max(2048).optional(),
});

export async function handleInboxWait(request: Request, env: Env, url: URL, ctx: ExecutionContext) {
  if (!env.DISCORD_INBOX || url.hostname !== env.MCP_HOST || request.method !== "GET" ||
    !env.MCP_INBOX_READ_TOKENS) return hidden();
  const agents = loadAgents(env);
  if (agents.kind !== "agents") return hidden();

  const relays = tokenMap(env);
  const reads = tokenMap(env, env.MCP_INBOX_READ_TOKENS, [
    ...relays.values(), env.DISCORD_BOT_TOKEN, ...agents.agents.map((agent) => agent.token),
  ]);
  const agent = await authenticate(request, agents.agents, reads);
  const secret = agent && relays.get(agent.id);
  if (!agent || !secret || secret === agent.token) return hidden();

  const cache = { "Cache-Control": "no-store" };
  const bad = () => new Response(null, { status: 400, headers: cache });
  if (url.search.length > 6400) return bad();
  const entries = [...url.searchParams];
  if (new Set(entries.map(([key]) => key)).size !== entries.length) return bad();
  const parsed = waitQuery.safeParse(Object.fromEntries(entries));
  if (!parsed.success) return bad();
  const { wait_seconds = MAX_WAIT_SECONDS, ...args } = parsed.data;
  const key = await keyFor(secret, agent);
  const query = await prepareQuery(key, args, true);
  if ("error" in query) return bad();

  const guilds = [...agent.allowedGuilds!];
  const inbox = env.DISCORD_INBOX.getByName(scope(agent));
  const { limit, positionAllowed } = query;
  let { filter } = query;
  let page: InboxPage | undefined;
  if (filter.resume === undefined || filter.high !== undefined || wait_seconds === 0) {
    page = await inbox.list(filter, guilds, limit);
    if (page.messages.length || filter.high !== undefined || wait_seconds === 0) {
      return Response.json(await formatPage(key, filter, limit, positionAllowed, page), { headers: cache });
    }
    filter = { ...filter, resume: page.high };
  }

  if (request.signal.aborted) return new Response(null, { status: 499, headers: cache });
  const waitId = crypto.randomUUID();
  const cancel = () => ctx.waitUntil(inbox.cancelWait(waitId).catch(() => {}));
  request.signal.addEventListener("abort", cancel, { once: true });
  let result: Response;
  try {
    // The explicit cancel releases the DO slot even if the platform does not forward the fetch abort.
    result = await inbox.fetch("https://inbox.internal/wait", {
      method: "POST", headers: { "X-Wait-Id": waitId },
      body: JSON.stringify({ filter, guilds, limit, waitSeconds: wait_seconds }),
    });
  } finally {
    request.signal.removeEventListener("abort", cancel);
  }
  if (result.status === 429) return new Response(null, { status: 429, headers: { ...cache, "Retry-After": "1" } });
  if (!result.ok) return new Response(null, { status: result.status, headers: cache });
  page = await result.json<InboxPage>();
  return Response.json(await formatPage(key, filter, limit, positionAllowed, page), { headers: cache });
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

type PreparedQuery = { filter: Omit<Window, "high"> & { high?: number }; limit: number; positionAllowed: boolean };

async function prepareQuery(key: CryptoKey, args: z.infer<typeof input>, defaultMentions: boolean): Promise<PreparedQuery | { error: string }> {
  const supplied = args.cursor ?? args.position;
  const token = supplied ? await decode(key, supplied) : undefined;
  if ((args.cursor !== undefined || args.position !== undefined)
    && (!token || args.after !== undefined || args.before !== undefined ||
      args.mentions_only !== undefined || args.limit !== undefined ||
      (args.cursor !== undefined && args.position !== undefined) ||
      token.kind !== (args.cursor !== undefined ? "page" : "position"))) {
    return { error: "無効なカーソル、またはカーソルと他の条件が同時に指定されています。" };
  }
  const before = args.before === undefined ? Date.now() : Date.parse(args.before);
  const after = args.after === undefined ? before - 300_000 : Date.parse(args.after);
  if (!Number.isFinite(after) || !Number.isFinite(before) || after >= before) {
    return { error: "after は before より前の時刻を指定してください。" };
  }
  const filter = token?.kind === "page" ? token.filter : {
    after, before, mentions: token?.mentions ?? args.mentions_only ?? defaultMentions,
    resume: token?.high, high: undefined,
  };
  return {
    filter,
    limit: token?.kind === "page" ? token.limit : (args.limit ?? 100),
    positionAllowed: token?.kind === "page" ? token.positionAllowed === true : args.before === undefined,
  };
}

async function formatPage(key: CryptoKey, filter: Omit<Window, "high">, limit: number, positionAllowed: boolean, page: InboxPage) {
  const next = page.last && await encode(key, { kind: "page", limit, positionAllowed,
    filter: { ...filter, high: page.high, last: page.last } });
  const position = !next && positionAllowed
    ? await encode(key, { kind: "position", high: page.high, mentions: filter.mentions })
    : null;
  return {
    messages: page.messages,
    after: filter.resume === undefined ? new Date(filter.after).toISOString() : null,
    before: filter.resume === undefined ? new Date(filter.before).toISOString() : null,
    order: filter.resume === undefined ? "sent_at" : "insertion",
    mentions_only: filter.mentions,
    next_cursor: next ?? null,
    position,
  };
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
    const query = await prepareQuery(key, args, false);
    if ("error" in query) return error(query.error);
    const { filter, limit, positionAllowed } = query;
    const page = await inbox.list(filter, guilds, limit);
    const data = await formatPage(key, filter, limit, positionAllowed, page);
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
  });
}
