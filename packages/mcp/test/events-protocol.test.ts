import { describe, expect, mock, test } from "bun:test";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "../src/server";
import { DISCORD_MESSAGE_CREATED, discordCallbackData, discordEventData, type EventCallbacks } from "../src/events/protocol";

const GUILD = "123456789012345678";
const OTHER = "123456789012345679";
const local = "http://localhost:8788/mcp";
const env = { DISCORD_BOT_TOKEN: "fake", ALLOWED_GUILD_IDS: GUILD } as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function services() {
  const authorize = mock<EventCallbacks["authorize"]>(async (filter) => filter.guild_id === GUILD);
  const subscribe = mock<EventCallbacks["subscribe"]>(async () => ({
    id: "sub_example",
    refreshBefore: "2026-12-13T02:00:00Z",
    cursor: null,
    truncated: false,
  }));
  const unsubscribe = mock<EventCallbacks["unsubscribe"]>(async () => {});
  return { authorize, subscribe, unsubscribe };
}

async function request(method: string, params: object | undefined, events?: EventCallbacks, modern = false) {
  const handler = createMcpHandler(() => createServer(env, undefined, undefined, events), {
    route: "/mcp",
    allowedHostnames: ["localhost"],
  });
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: modern ? {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
        [CLIENT_CAPABILITIES_META_KEY]: {},
        [CLIENT_INFO_META_KEY]: { name: "test", version: "0.0.1" },
      },
    } : params,
  };
  const response = await handler(new Request(local, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Host: "localhost:8788",
      ...(modern ? { "MCP-Protocol-Version": "2026-07-28", "MCP-Method": method } : {}),
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  }), env, ctx);
  const raw = await response.text();
  const data = raw.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : raw);
}

const args = {
  name: DISCORD_MESSAGE_CREATED,
  arguments: { guild_id: GUILD },
  delivery: { mode: "webhook", url: "https://callbacks.example.com/test", secret: "whsec_" + btoa("s".repeat(32)), cursor: null },
};
describe("MCP Events extension at the real HTTP transport boundary", () => {
  test("advertises events only when configured over Streamable HTTP", async () => {
    const init = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.1" },
    };
    expect((await request("initialize", init, services())).result.capabilities.events).toEqual({});
    expect((await request("initialize", init)).result.capabilities.events).toBeUndefined();
  });

  test("advertises events for MCP 2.0", async () => {
    const result = await request("server/discover", {}, services(), true);
    expect(result.error).toBeUndefined();
    expect(result.result.capabilities.events).toEqual({});
  });

  test("discovery describes Discord IDs without text and allows no-params discovery", async () => {
    const result = (await request("events/list", undefined, services())).result;
    expect(result.events[0]).toMatchObject({
      name: DISCORD_MESSAGE_CREATED,
      delivery: ["webhook"],
      inputSchema: { required: ["guild_id"] },
      payloadSchema: { properties: {
        message_id: { type: "string" },
        backlog: { required: ["omitted_count", "channels"] },
      } },
    });
    expect(result.events[0].payloadSchema.properties.text).toBeUndefined();
    expect(result.events[0].payloadSchema.required).not.toContain("backlog");
  });

  test("only callbacks can add bounded ID-only omission details to a single message", () => {
    const data = { guild_id: GUILD, channel_id: OTHER, author_id: GUILD, message_id: OTHER, source: "user" } as const;
    const channel = { channel_id: OTHER, count: 9, oldest_message_id: GUILD };
    const aggregate = { ...data, backlog: { omitted_count: 9, channels: [channel] } };
    expect(discordCallbackData.parse(data)).toEqual(data);
    expect(discordCallbackData.parse(aggregate)).toEqual(aggregate);
    expect(discordEventData.safeParse(aggregate).success).toBe(false);
    for (const invalid of [
      { ...channel, count: 0 }, { ...channel, count: 100 }, { ...channel, oldest_message_id: "invalid" },
      { ...channel, content: "private" }, { ...channel, display_name: "private" },
    ]) {
      expect(discordCallbackData.safeParse({
        ...data, backlog: { omitted_count: 9, channels: [invalid] },
      }).success).toBe(false);
    }
  });

  test("only passes authorized and syntactically valid subscriptions to the backend", async () => {
    const e = services();
    expect((await request("events/subscribe", args, e)).result.id).toBe("sub_example");
    expect((await request("events/subscribe", { ...args, arguments: { guild_id: OTHER } }, e)).error.code).toBe(-32602);
    expect((await request("events/subscribe", { ...args, delivery: { ...args.delivery, url: "http://localhost/" } }, e)).error.code).toBe(-32602);
    expect((await request("events/subscribe", { ...args, delivery: { ...args.delivery, secret: "whsec_invalid" } }, e)).error.code).toBe(-32602);
    expect(e.subscribe).toHaveBeenCalledTimes(1);
  });

  test("unsubscribe accepts the draft minimal delivery URL shape", async () => {
    const e = services();
    const result = await request("events/unsubscribe", { ...args, delivery: { url: args.delivery.url } }, e);
    expect(result.error).toBeUndefined();
    expect(e.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
