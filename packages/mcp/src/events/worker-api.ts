import { createRest } from "@discord-mcp/discord";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadAgents, type AgentBinding } from "../agents";
import { createContext, guildChannel, snowflakeSchema } from "../tools/common";
import { discordEventData, type DiscordEventFilter, type EventCallbacks } from "./protocol";
import { candidateFor, subscriptionKey } from "./state";

const bridgeSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("poll") }),
  z.strictObject({
    op: z.literal("verify"),
    id: z.string().regex(/^sub_[a-f0-9]{64}$/),
    challenge: z.uuid(),
    ok: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("emit"),
    timestamp: z.iso.datetime({ offset: true }),
    data: discordEventData,
  }),
]);

type EnabledEvents = { agent: AgentBinding; guilds: ReadonlySet<string>; scope: string };
function config(env: Env): EnabledEvents | null {
  if (!env.MCP_EVENTS_BRIDGE_HOST || !env.MCP_EVENTS_AGENT_ID || !env.MCP_EVENTS_RELAY_TOKEN
    || !/^[0-9a-f]{64}$/.test(env.MCP_EVENTS_RELAY_TOKEN) || !env.MCP_EVENTS_RELAY) return null;
  const agents = loadAgents(env);
  if (agents.kind !== "agents") return null;
  const agent = agents.agents.find((candidate) => candidate.id === env.MCP_EVENTS_AGENT_ID);
  // Never inherit "all servers" for event publication.
  if (!agent?.configured || !agent.allowedGuilds?.size) return null;
  return { agent, guilds: agent.allowedGuilds, scope: JSON.stringify([agent.id, agent.email]) };
}

async function eventAllowed(filter: DiscordEventFilter, settings: EnabledEvents, env: Env) {
  if (!settings.guilds.has(filter.guild_id)) return false;
  const rest = createRest({ token: settings.agent.token });
  try {
    if (filter.channel_id) {
      return (await guildChannel(createContext(env, rest, settings.agent), filter.channel_id)).guild_id === filter.guild_id;
    }
    // Recheck the bot's access when creating or refreshing a subscription.
    const guild = await rest.get<{ id: string }>(`/guilds/${filter.guild_id}`);
    return guild.id === filter.guild_id;
  } catch {
    return false;
  }
}

export function eventsForAgent(env: Env, signedInAgent?: AgentBinding): EventCallbacks | undefined {
  const settings = config(env);
  if (!settings || signedInAgent?.id !== settings.agent.id || signedInAgent.email !== settings.agent.email) return;
  const store = env.MCP_EVENTS_RELAY.getByName(settings.scope);
  return {
    authorize: (filter) => eventAllowed(filter, settings, env),
    async subscribe(params) {
      const id = await subscriptionKey(settings.scope, params);
      const candidate = candidateFor(id, params, Date.now());
      const pending = await store.begin(candidate);
      if (!pending) throw new ProtocolError(-32603, "Too many Discord event subscriptions");
      do {
        const result = await store.result(id, pending.challenge);
        if (result.status === "verified") {
          return { id, refreshBefore: new Date(result.expires).toISOString(), cursor: null, truncated: false };
        }
        if (result.status === "rejected")
          throw new ProtocolError(-32015, "Callback verification rejected", { reason: "challenge_failed" });
        await new Promise((resolve) => setTimeout(resolve, 175));
      } while (Date.now() < pending.deadline);
      throw new ProtocolError(-32015, "Callback verification timed out", { reason: "timeout" });
    },
    async unsubscribe(params) {
      await store.remove(await subscriptionKey(settings.scope, params));
    },
  };
}

const hidden = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
const output = (value: object) => Response.json(value, { headers: { "Cache-Control": "no-store" } });

async function authorized(req: Request, secret: string) {
  const header = req.headers.get("authorization");
  if (header?.length !== 71 || !header.startsWith("Bearer ")) return false;
  const te = new TextEncoder();
  const expected = await crypto.subtle.digest("SHA-256", te.encode(secret));
  const actual = await crypto.subtle.digest("SHA-256", te.encode(header.slice(7)));
  return crypto.subtle.timingSafeEqual(expected, actual);
}

// This endpoint is reachable only on the explicitly configured relay host.
// It never grants access to the /mcp route. It accepts IDs alone, and only from
// the provisioned Discord Gateway connector.
export async function handleEventsBridge(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST" || url.hostname !== env.MCP_EVENTS_BRIDGE_HOST
    || url.pathname !== "/events/bridge" || url.search) return hidden();
  const settings = config(env);
  if (!settings || !(await authorized(req, env.MCP_EVENTS_RELAY_TOKEN!))) return hidden();
  const reader = req.body?.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let body = "";
  let count = 0;
  try {
    if (!reader) return new Response(null, { status: 400 });
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      count += part.value.byteLength;
      if (count > 4096) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(part.value, { stream: true });
    }
    body += decoder.decode();
  } catch {
    return new Response(null, { status: 400 });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return new Response(null, { status: 400 }); }
  const request = bridgeSchema.safeParse(parsed);
  if (!request.success) return new Response(null, { status: 400 });
  const store = env.MCP_EVENTS_RELAY.getByName(settings.scope);
  const input = request.data;
  switch (input.op) {
    case "poll": {
      const pending = await store.pending();
      return output({ pending: pending.filter((entry) => settings.guilds.has(entry.candidate.guild)) });
    }
    case "verify":
      return output({ accepted: await store.verify(input.id, input.challenge, input.ok) });
    case "emit":
      if (!settings.guilds.has(input.data.guild_id)) return hidden();
      return output({ jobs: await store.deliver(input, [...settings.guilds]) });
  }
}
