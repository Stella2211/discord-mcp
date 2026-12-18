import { createMcpHandler } from "agents/mcp/server";
import { verifyAccess } from "./access";
import { findAgent, loadAgents, type AgentBinding } from "./agents";
import { handleInbox, handleInboxWait } from "./inbox/api";
import { createServer } from "./server";
import { eventsForAgent, handleEventsBridge } from "./events/worker-api";

const notFound = () => new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });

const plain = (status: number, body: string) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

// ローカル開発専用。DEV_BYPASS_ACCESS=1 かつ localhost / 127.0.0.1 宛のときだけ真になる。
// 本番のカスタムドメイン宛では hostname が一致しないので、変数を誤って設定しても効かない。
function isLocalDev(url: URL, env: Env): boolean {
  return env.DEV_BYPASS_ACCESS === "1" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

// 接続者のメールアドレスから、使う Bot を決める。決まらなければ Response（拒否）を返す。
// AGENTS_JSON がある構成ではバインディングが必須で、登録の無いメールはどの Bot も使えない。
// AGENTS_JSON が無ければ従来どおり、ALLOWED_EMAIL の1人だけが DISCORD_BOT_TOKEN を使う（agent は undefined）
function authorize(email: string, env: Env): { agent?: AgentBinding } | Response {
  const config = loadAgents(env);
  if (config.kind === "invalid") {
    console.log(JSON.stringify({ access: "agents_misconfigured" }));
    return plain(500, "Server misconfigured");
  }
  if (config.kind === "legacy") {
    if (!env.ALLOWED_EMAIL) {
      console.log(JSON.stringify({ access: "misconfigured" }));
      return plain(500, "Server misconfigured");
    }
    if (email !== env.ALLOWED_EMAIL.toLowerCase()) {
      console.log(JSON.stringify({ access: "email_mismatch" }));
      return plain(403, "Forbidden");
    }
    return {};
  }
  const agent = findAgent(config.agents, email);
  if (!agent) {
    console.log(JSON.stringify({ access: "agent_not_bound" }));
    return plain(403, "Forbidden");
  }
  if (!agent.configured) {
    console.log(JSON.stringify({ access: "agent_disabled", agent: agent.id }));
    return plain(403, "Forbidden");
  }
  return { agent };
}

// ローカル開発（DEV_BYPASS_ACCESS）のときの Bot の選択。DEV_AGENT_ID があればその Bot で動かす。
// AGENTS_JSON が無い構成・DEV_AGENT_ID が無ければ従来どおり単一 Bot。壊れた AGENTS_JSON はここでも fail closed
function devAgent(env: Env): { agent?: AgentBinding } | Response {
  const config = loadAgents(env);
  if (config.kind === "invalid") {
    console.log(JSON.stringify({ access: "agents_misconfigured" }));
    return plain(500, "Server misconfigured");
  }
  if (config.kind === "legacy" || !env.DEV_AGENT_ID) return {};
  const agent = config.agents.find((a) => a.id === env.DEV_AGENT_ID);
  if (!agent || !agent.configured) {
    console.log(JSON.stringify({ access: "agent_disabled", agent: env.DEV_AGENT_ID }));
    return plain(500, "Server misconfigured");
  }
  return { agent };
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/events/bridge") return handleEventsBridge(request, env, url);
    if (url.pathname === "/events/inbox/wait") return handleInboxWait(request, env, url, ctx);
    if (url.pathname === "/events/inbox") return handleInbox(request, env, url);
    const dev = isLocalDev(url, env);
    if (!dev && (!env.MCP_HOST || url.hostname !== env.MCP_HOST)) return notFound();
    if (url.pathname !== "/mcp") return notFound();
    let agent: AgentBinding | undefined;
    if (dev) {
      const picked = devAgent(env);
      if (picked instanceof Response) return picked;
      agent = picked.agent;
    } else {
      const identity = await verifyAccess(request, env);
      if (identity instanceof Response) return identity;
      const picked = authorize(identity.email, env);
      if (picked instanceof Response) return picked;
      agent = picked.agent;
    }
    const handler = createMcpHandler(() => createServer(env, undefined, agent, eventsForAgent(env, agent), ctx, request.signal), {
      route: "/mcp",
      corsOptions: false,
      allowedHostnames: dev ? ["localhost", "127.0.0.1"] : [env.MCP_HOST],
    });
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
