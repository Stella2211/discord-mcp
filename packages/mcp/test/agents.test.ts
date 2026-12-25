import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { agentsJsonError, loadAgents } from "../src/agents";

// 複数 Bot 構成（AGENTS_JSON）の単体テストと、Access の JWT ごとの Bot の切り替わりを見る結合テスト。
// Discord は Authorization のトークンごとに違う Bot・サーバーを返す偽物に差し替える

// access.ts の JWKS キャッシュはチームドメインがキーなので、routing.test.ts とは別のドメインにする
const TEAM = "team-agents.cloudflareaccess.com";
const AUD = "aud";
const HOST = "mcp.example.com";
const GA = "100000000000000001";
const GB = "100000000000000002";
const CH = "110000000000000001";
const MSG = "300000000000000001";

const AGENTS_JSON = JSON.stringify({
  agents: [
    { id: "agent-a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_AGENT_A", allowedGuildIds: [GA] },
    { id: "agent-b", email: "b@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_AGENT_B" },
    // トークンのシークレットを入れていないエージェント（接続を断る側の確認用）
    { id: "agent-c", email: "c@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_AGENT_C" },
  ],
});

const baseEnv = (over: Record<string, unknown> = {}) =>
  ({
    DISCORD_BOT_TOKEN: "legacy-token",
    ALLOWED_EMAIL: "me@example.com",
    MCP_HOST: HOST,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_GUILD_IDS: "",
    AGENTS_JSON,
    DISCORD_BOT_TOKEN_AGENT_A: "token-a",
    DISCORD_BOT_TOKEN_AGENT_B: "token-b",
    ...over,
  }) as unknown as Env;

describe("loadAgents", () => {
  test("AGENTS_JSON が無ければ従来モード", () => {
    expect(loadAgents(baseEnv({ AGENTS_JSON: undefined })).kind).toBe("legacy");
    expect(loadAgents(baseEnv({ AGENTS_JSON: "  " })).kind).toBe("legacy");
  });

  test("バインディングとトークンを解決する", () => {
    const config = loadAgents(baseEnv());
    if (config.kind !== "agents") throw new Error("agents のはず");
    const a = config.agents.find((x) => x.id === "agent-a")!;
    expect(a.email).toBe("a@example.com");
    expect(a.token).toBe("token-a");
    expect(a.configured).toBe(true);
    expect(a.allowedGuilds).toEqual(new Set([GA]));
    const b = config.agents.find((x) => x.id === "agent-b")!;
    expect(b.allowedGuilds).toBeNull();
    // シークレットが無いエージェントは未構成として残る（接続時に断る）
    const c = config.agents.find((x) => x.id === "agent-c")!;
    expect(c.configured).toBe(false);
  });

  test("email は小文字化して照合する", () => {
    const config = loadAgents(baseEnv({ AGENTS_JSON: AGENTS_JSON.replace("a@example.com", "A@Example.COM") }));
    if (config.kind !== "agents") throw new Error("agents のはず");
    expect(config.agents[0]!.email).toBe("a@example.com");
  });

  test("allowedGuildIds が不正なら全体の設定を拒否する", () => {
    for (const allowedGuildIds of [GA, null, {}, ["abc"], [GA, 42]]) {
      const json = JSON.stringify({ agents: [{ id: "x", email: "x@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_X", allowedGuildIds }] });
      expect(agentsJsonError(json)).toContain("allowedGuildIds");
      expect(loadAgents(baseEnv({ AGENTS_JSON: json })).kind).toBe("invalid");
    }
  });

  test("allowedGuildIds の明示的な空配列は全サーバーを拒否する", () => {
    const json = JSON.stringify({ agents: [{ id: "x", email: "x@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_X", allowedGuildIds: [] }] });
    const config = loadAgents(baseEnv({ AGENTS_JSON: json, DISCORD_BOT_TOKEN_X: "token-x" }));
    if (config.kind !== "agents") throw new Error("agents のはず");
    expect(config.agents[0]!.allowedGuilds).toEqual(new Set());
  });

  test("別エージェントが同じ Bot シークレットを参照する設定を拒否する", () => {
    const botTokenEnv = "DISCORD_BOT_TOKEN_SHARED";
    const json = JSON.stringify({ agents: [
      { id: "a", email: "a@example.com", botTokenEnv },
      { id: "b", email: "b@example.com", botTokenEnv },
    ] });
    expect(agentsJsonError(json)).toContain("botTokenEnv");
    expect(loadAgents(baseEnv({ AGENTS_JSON: json })).kind).toBe("invalid");
  });

  test("壊れた設定は invalid（fail closed）", () => {
    const cases = [
      "{not json",
      JSON.stringify({ agents: [] }),
      JSON.stringify({ agents: [{ id: "a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_A" }, { id: "b", email: "A@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_B" }] }), // email 重複（大文字小文字を区別しない）
      JSON.stringify({ agents: [{ id: "a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_A" }, { id: "a", email: "b@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_B" }] }), // id 重複
      JSON.stringify({ agents: [{ id: "a", email: "a@example.com", botTokenEnv: "ALLOWED_EMAIL" }] }), // トークン以外のシークレットを指す
      JSON.stringify({ agents: [{ id: "a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN" }] }), // 単一 Bot 用の名前は不可
      JSON.stringify({ agents: [{ id: "Agent A", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_A" }] }), // id の形
      JSON.stringify({ agents: [{ id: "a", email: "not-an-email", botTokenEnv: "DISCORD_BOT_TOKEN_A" }] }),
    ];
    for (const raw of cases) {
      expect(loadAgents(baseEnv({ AGENTS_JSON: raw })).kind).toBe("invalid");
      expect(agentsJsonError(raw)).not.toBeNull();
    }
    expect(agentsJsonError(AGENTS_JSON)).toBeNull();
  });
});

// ---- 結合テスト ----

const BOTS: Record<string, { id: string; username: string }> = {
  "token-a": { id: "900000000000000001", username: "bot-a" },
  "token-b": { id: "900000000000000002", username: "bot-b" },
};
const posts: { authorization: string | null; path: string }[] = [];

let worker: ExportedHandler<Env>;
let privateKey: CryptoKey;
const realFetch = globalThis.fetch;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith("/cdn-cgi/access/certs")) return Response.json({ keys: [jwk] });
    if (url.origin !== "https://discord.com") return realFetch(input, init);
    const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
    const authorization = headers.get("authorization");
    const token = authorization?.replace(/^Bot /, "") ?? "";
    const bot = BOTS[token];
    const path = url.pathname.slice("/api/v10".length);
    const method = init?.method ?? "GET";
    if (!bot) return Response.json({ code: 0, message: "401: Unauthorized" }, { status: 401 });
    if (method === "POST") posts.push({ authorization, path });
    if (path === "/users/@me") return Response.json({ id: bot.id, username: bot.username, bot: true });
    if (path === "/users/@me/guilds") return Response.json([{ id: GA, name: "連携サーバー" }, { id: GB, name: "仕事サーバー" }]);
    if (path === `/channels/${CH}`) return Response.json({ id: CH, type: 0, name: "general", guild_id: GA });
    if (path === `/channels/${CH}/messages` && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { content: string };
      return Response.json({
        id: MSG,
        channel_id: CH,
        guild_id: GA,
        author: { id: bot.id, username: bot.username, bot: true },
        content: body.content,
        timestamp: "2026-12-07T00:00:00.000Z",
        type: 0,
        mentions: [],
        mention_roles: [],
        mention_everyone: false,
        attachments: [],
        embeds: [],
      });
    }
    return Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 });
  }) as typeof fetch;
  worker = (await import("../src/index")).default;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const token = (email: string) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(`https://${TEAM}`).setAudience(AUD).setExpirationTime("5m").sign(privateKey);

let rpcId = 0;
async function call(name: string, args: Record<string, unknown>, email: string, over: Record<string, unknown> = {}) {
  const res = await worker.fetch!(
    new Request(`https://${HOST}/mcp`, {
      method: "POST",
      headers: { Host: HOST, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": await token(email) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }) as never,
    baseEnv(over),
    ctx,
  );
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  const body = JSON.parse(data ? data.slice(6) : text) as { result?: { content: { text: string }[]; isError?: boolean } };
  const r = body.result!;
  return { status: res.status, text: r ? r.content.map((c) => c.text).join("\n") : text, isError: r?.isError ?? false };
}

async function status(email: string, over: Record<string, unknown> = {}) {
  const res = await worker.fetch!(
    new Request(`https://${HOST}/mcp`, {
      method: "POST",
      headers: { Host: HOST, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": await token(email) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } }),
    }) as never,
    baseEnv(over),
    ctx,
  );
  return res.status;
}

describe("multi-bot routing", () => {
  test("each agent sees its own bot and its allowed guilds", async () => {
    const a = await call("list_guilds", {}, "a@example.com");
    expect(a.isError).toBe(false);
    expect(a.text).toContain("bot-a");
    expect(a.text).toContain("連携サーバー");
    // agent-a は allowedGuildIds で連携サーバーだけに限られている
    expect(a.text).not.toContain("仕事サーバー");

    const b = await call("list_guilds", {}, "b@example.com");
    expect(b.isError).toBe(false);
    expect(b.text).toContain("bot-b");
    expect(b.text).toContain("連携サーバー");
    expect(b.text).toContain("仕事サーバー");
  });

  test("send_message posts with the agent's own bot token", async () => {
    posts.length = 0;
    const r = await call("send_message", { channel_id: CH, content: "テスト" }, "a@example.com");
    expect(r.isError).toBe(false);
    expect(posts).toEqual([{ authorization: "Bot token-a", path: `/channels/${CH}/messages` }]);
  });

  test("an agent cannot write outside its allowed guilds", async () => {
    posts.length = 0;
    // allowedGuildIds を GB だけに差し替えると、GA に属する CH へは書けなくなる
    const json = JSON.stringify({ agents: [{ id: "agent-a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_AGENT_A", allowedGuildIds: [GB] }] });
    const r = await call("send_message", { channel_id: CH, content: "テスト" }, "a@example.com", { AGENTS_JSON: json });
    expect(r.isError).toBe(true);
    expect(posts).toEqual([]);
  });

  test("unbound emails and tokenless agents are refused; broken AGENTS_JSON fails closed", async () => {
    expect(await status("nobody@example.com")).toBe(403);
    expect(await status("c@example.com")).toBe(403);
    expect(await status("a@example.com", { AGENTS_JSON: "{broken" })).toBe(500);
    expect(await status("a@example.com")).toBe(200);
  });
});

test("検査の理由に設定した値を入れない", () => {
  const entry = { id: "secret-agent", email: "someone@secret.test", botTokenEnv: "DISCORD_BOT_TOKEN_SECRET" };
  const bad = [
    [entry, { ...entry, email: "other@secret.test", botTokenEnv: "DISCORD_BOT_TOKEN_OTHER" }],
    [entry, { ...entry, id: "secret-two" }],
    [{ ...entry, email: "secret-not-an-address" }],
    [{ ...entry, botTokenEnv: "SECRET_NAME" }],
    [{ ...entry, allowedGuildIds: ["secret"] }],
  ];
  for (const agents of bad) {
    const reason = agentsJsonError(JSON.stringify({ agents }));
    expect(reason).not.toBeNull();
    expect(reason!.toLowerCase()).not.toContain("secret");
  }
});
