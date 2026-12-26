import { ProtocolError, type McpServer, type ServerCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { snowflakeSchema } from "../tools/common";

export const DISCORD_MESSAGE_CREATED = "discord.message.created" as const;
export const discordEventFilter = z.strictObject({
  guild_id: snowflakeSchema,
  channel_id: snowflakeSchema.optional(),
});
export type DiscordEventFilter = z.infer<typeof discordEventFilter>;

export const discordEventData = z.strictObject({
  guild_id: snowflakeSchema,
  channel_id: snowflakeSchema,
  message_id: snowflakeSchema,
  author_id: snowflakeSchema,
  parent_channel_id: snowflakeSchema.optional(),
  source: z.enum(["user", "bot", "webhook"]),
});
export type DiscordEventData = z.infer<typeof discordEventData>;

// The bridge adds this only after resolving channel-scoped subscriptions.
// Broker lookups still accept a single message, never a cross-channel summary.
export const discordCallbackData = discordEventData.extend({
  backlog: z.strictObject({
    omitted_count: z.int().min(1).max(99),
    channels: z.array(z.strictObject({
      channel_id: snowflakeSchema,
      count: z.int().min(1).max(99),
      oldest_message_id: snowflakeSchema,
    })).min(1).max(99),
  }).optional(),
});

const callback = z.string().max(2048).refine((s) => {
  try {
    const url = new URL(s);
    return url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}, "Expected an HTTPS callback URL without credentials, a fragment or a custom port");

const secret = z.string().max(100).refine((value) => {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const encoded = value.slice(6);
    const bytes = atob(encoded);
    return bytes.length >= 24 && bytes.length <= 64 && btoa(bytes) === encoded;
  } catch {
    return false;
  }
}, "Expected a Standard Webhooks secret");

const subscribe = z.object({
  name: z.literal(DISCORD_MESSAGE_CREATED),
  arguments: discordEventFilter,
  delivery: z.strictObject({
    mode: z.literal("webhook"),
    url: callback,
    secret,
    cursor: z.null().optional(),
  }),
  ttlMs: z.number().int().positive().nullable().optional(),
});
const unsubscribe = z.object({
  name: z.literal(DISCORD_MESSAGE_CREATED),
  arguments: discordEventFilter,
  delivery: z.strictObject({ mode: z.literal("webhook").optional(), url: callback }),
});
export type SubscribeParams = z.infer<typeof subscribe>;
export type UnsubscribeParams = z.infer<typeof unsubscribe>;

export interface EventCallbacks {
  // Backend must authenticate, validate public callback connections, and
  // verify the signed challenge before activation.
  authorize(filter: DiscordEventFilter): Promise<boolean>;
  subscribe(params: SubscribeParams): Promise<{
    id: string;
    refreshBefore: string;
    cursor: null;
    truncated: false;
  }>;
  unsubscribe(params: UnsubscribeParams): Promise<void>;
}

export function registerDiscordEvents(mcp: McpServer, events: EventCallbacks): void {
  // The event draft is outside the base SDK type but part of the wire
  // capability set consumed by ChatGPT. Verify both handshake paths in tests.
  const capabilities: ServerCapabilities & { events: Record<string, never> } = { events: {} };
  mcp.server.registerCapabilities(capabilities);
  mcp.server.setRequestHandler("events/list", { params: z.object({}).optional() }, async () => ({
    events: [{
      name: DISCORD_MESSAGE_CREATED,
      description: "A new message in an authorized Discord server, optionally scoped to a channel and its threads. When 10 or more messages are pending in a server, the latest matching message can include backlog: the omitted count and each affected channel’s omitted count and oldest omitted message ID. No message content or names.",
      delivery: ["webhook"],
      inputSchema: z.toJSONSchema(discordEventFilter),
      payloadSchema: z.toJSONSchema(discordCallbackData),
    }],
  }));
  mcp.server.setRequestHandler("events/subscribe", { params: subscribe }, async (params) => {
    if (!(await events.authorize(params.arguments))) {
      throw new ProtocolError(-32602, "Discord event filter is not available");
    }
    return events.subscribe(params);
  });
  mcp.server.setRequestHandler("events/unsubscribe", { params: unsubscribe }, async (params) => {
    // Cleanup must remain possible after channel access is revoked. The
    // backend computes the subscription key using the authenticated owner.
    await events.unsubscribe(params);
    return {};
  });
}
