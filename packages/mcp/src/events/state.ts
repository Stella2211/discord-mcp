import { DISCORD_MESSAGE_CREATED, type DiscordEventData, type SubscribeParams, type UnsubscribeParams } from "./protocol";

export const CALLBACK_VERIFICATION_MS = 10_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * DEFAULT_TTL_MS;
export const MAX_SUBSCRIPTIONS = 16;

export interface RelaySubscription {
  id: string;
  guild: string;
  channel?: string;
  url: string;
  secret: string;
  expires: number;
}
export interface RelayVerification {
  candidate: RelaySubscription;
  challenge: string;
  deadline: number;
}
export interface DiscordMessageEnvelope {
  timestamp: string;
  data: DiscordEventData;
}

// The ID is associated with a single authenticated agent scope; the backend
// never uses a caller-supplied subscription ID to refresh or unsubscribe.
export async function subscriptionKey(scope: string, params: SubscribeParams | UnsubscribeParams): Promise<string> {
  const canonical = JSON.stringify([
    scope,
    params.name,
    params.arguments.guild_id,
    params.arguments.channel_id ?? null,
    new URL(params.delivery.url).href,
  ]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return "sub_" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function candidateFor(id: string, params: SubscribeParams, now: number): RelaySubscription {
  return {
    id,
    guild: params.arguments.guild_id,
    channel: params.arguments.channel_id,
    url: new URL(params.delivery.url).href,
    secret: params.delivery.secret,
    expires: now + Math.min(params.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS),
  };
}

export function eventFor(message: DiscordMessageEnvelope) {
  return {
    eventId: `discord-${message.data.guild_id}-${message.data.message_id}`,
    name: DISCORD_MESSAGE_CREATED,
    timestamp: message.timestamp,
    data: message.data,
    cursor: null,
  };
}

export function matches(
  sub: RelaySubscription, message: DiscordEventData, allowedGuilds: ReadonlySet<string>, now: number,
): boolean {
  return sub.expires > now && allowedGuilds.has(message.guild_id) && sub.guild === message.guild_id
    && (sub.channel === undefined || sub.channel === message.channel_id || sub.channel === message.parent_channel_id);
}
