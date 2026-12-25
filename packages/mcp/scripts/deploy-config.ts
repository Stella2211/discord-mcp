// デプロイ用の設定 wrangler.deploy.jsonc を作る（bun run deploy の前半。CI も手元も同じ）。
// wrangler.jsonc のプレースホルダーを、環境変数 MCP_HOST・ACCESS_TEAM_DOMAIN・ACCESS_AUD の値に置き換えて書き出す。
// 環境変数 ALLOWED_GUILD_IDS は任意。あれば vars.ALLOWED_GUILD_IDS を置き換え、無い（空の）ときは wrangler.jsonc の値をそのまま使う。
// wrangler.jsonc は書き換えない。生成物は git に入らない（.gitignore）。wrangler は main などの相対パスを
// 設定ファイルの場所から解決するので、wrangler.jsonc と同じフォルダに置く。
// AGENTS_JSON は任意。渡されたときだけ、形を検査して（agents.ts の検査と共通）生成物に入れる。
import { agentsJsonError } from "../src/agents";

// 生成するファイルの名前。package.json の deploy スクリプトの --config と揃える
export const DEPLOY_CONFIG = "wrangler.deploy.jsonc";

export type DeployValues = { MCP_HOST: string; ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; ALLOWED_GUILD_IDS?: string; AGENTS_JSON?: string; MCP_EVENTS_BRIDGE_HOST?: string; MCP_EVENTS_AGENT_ID?: string };

export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

// 値を検査する。JSON の文字列に埋め込むので、ホスト名と英数字以外は受け付けない
export function validate(values: Record<string, string | undefined>): DeployValues {
  const host = values.MCP_HOST?.trim() ?? "";
  const team = values.ACCESS_TEAM_DOMAIN?.trim() ?? "";
  const aud = values.ACCESS_AUD?.trim() ?? "";
  const missing = (["MCP_HOST", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"] as const).filter((k) => !values[k]?.trim());
  if (missing.length > 0) throw new Error(`値がない: ${missing.join(", ")}`);
  if (!HOSTNAME.test(host) || /(^|\.)example\.com$/i.test(host)) throw new Error("MCP_HOST がホスト名ではない（例のままになっていないか）");
  if (!HOSTNAME.test(team)) throw new Error("ACCESS_TEAM_DOMAIN がホスト名ではない");
  if (!/^[a-z0-9]+$/i.test(aud)) throw new Error("ACCESS_AUD は英数字だけ（Access アプリの AUD タグ）");
  const result: DeployValues = { MCP_HOST: host, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud };
  const guilds = normalizeGuildIds(values.ALLOWED_GUILD_IDS);
  if (guilds !== undefined) result.ALLOWED_GUILD_IDS = guilds;
  const agentsJson = values.AGENTS_JSON?.trim() ?? "";
  if (agentsJson) {
    const problem = agentsJsonError(agentsJson);
    if (problem) throw new Error(`AGENTS_JSON が不正: ${problem}`);
    result.AGENTS_JSON = agentsJson;
  }
  const bridgeHost = values.MCP_EVENTS_BRIDGE_HOST?.trim() || "";
  const mcpEventsAgent = values.MCP_EVENTS_AGENT_ID?.trim() || "";
  if (bridgeHost || mcpEventsAgent) {
    if (
      !HOSTNAME.test(bridgeHost)
      || (bridgeHost !== host && !/^pulsar-bot-mcp\.[a-z0-9][a-z0-9-]*\.workers\.dev$/.test(bridgeHost))
      || !/^[a-z0-9][a-z0-9-]*$/.test(mcpEventsAgent)
    ) throw new Error("MCP Events requires the MCP host or the exact Workers Dev host, plus an agent ID");
    const config = agentsJson ? JSON.parse(agentsJson) as { agents: { id: string; allowedGuildIds?: string[] }[] } : null;
    if (!config?.agents.some((agent) => agent.id === mcpEventsAgent && agent.allowedGuildIds?.length))
      throw new Error("MCP Events requires an agent with an explicit Discord guild allowlist");
    result.MCP_EVENTS_BRIDGE_HOST = bridgeHost;
    result.MCP_EVENTS_AGENT_ID = mcpEventsAgent;
  }
  return result;
}

// ALLOWED_GUILD_IDS（任意）。Worker の parseGuildList（src/tools/common.ts）と同じ形式：カンマ区切りで15〜21桁の数字。
// 空・空白だけなら undefined（wrangler.jsonc の値を使う）。形式が正しくなければ断る（Worker は何も許さなくなるため）
export function normalizeGuildIds(value: string | undefined): string | undefined {
  const ids = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) return undefined;
  if (!ids.every((id) => /^\d{15,21}$/.test(id))) throw new Error("ALLOWED_GUILD_IDS はカンマ区切りの Discord の ID（15〜21桁の数字）");
  return ids.join(",");
}

// "key": "…" の値を1か所だけ置き換える。見つからない・複数あるときは失敗させる
function replaceOne(text: string, key: string, value: string): string {
  const re = new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, "g");
  const count = text.match(re)?.length ?? 0;
  if (count !== 1) throw new Error(`wrangler.jsonc の "${key}" が ${count} か所ある（1か所のはず）`);
  return text.replace(re, (_m, head: string, tail: string) => `${head}${value}${tail}`);
}

// JSON の文字列に埋め込むためのエスケープ（AGENTS_JSON は JSON そのものを文字列として入れる）
function escapeJsonString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

export function applyDeployValues(text: string, values: DeployValues): string {
  let out = replaceOne(text, "pattern", values.MCP_HOST);
  out = replaceOne(out, "MCP_HOST", values.MCP_HOST);
  out = replaceOne(out, "ACCESS_TEAM_DOMAIN", values.ACCESS_TEAM_DOMAIN);
  out = replaceOne(out, "ACCESS_AUD", values.ACCESS_AUD);
  if (values.ALLOWED_GUILD_IDS !== undefined) out = replaceOne(out, "ALLOWED_GUILD_IDS", values.ALLOWED_GUILD_IDS);
  if (values.AGENTS_JSON !== undefined) out = replaceOne(out, "AGENTS_JSON", escapeJsonString(values.AGENTS_JSON));
  if (values.MCP_EVENTS_BRIDGE_HOST !== undefined && values.MCP_EVENTS_AGENT_ID !== undefined) {
    out = replaceOne(out, "MCP_EVENTS_BRIDGE_HOST", values.MCP_EVENTS_BRIDGE_HOST);
    out = replaceOne(out, "MCP_EVENTS_AGENT_ID", values.MCP_EVENTS_AGENT_ID);
    if (values.MCP_EVENTS_BRIDGE_HOST.endsWith(".workers.dev")) {
      out = out.replace('"workers_dev": false', '"workers_dev": true');
    }
  }
  return out;
}

if (import.meta.main) {
  try {
    const values = validate(process.env);
    const base = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    await Bun.write(new URL(`../${DEPLOY_CONFIG}`, import.meta.url), applyDeployValues(base, values));
    console.log(`${DEPLOY_CONFIG} を作った（ホスト: ${values.MCP_HOST}${values.AGENTS_JSON ? "、AGENTS_JSON あり" : ""}）`);
  } catch (err) {
    // 理由には設定した値を入れない。CI はこの接頭辞の行だけをログに出す
    console.error(`deploy-config: ${err instanceof Error ? err.message : "失敗した"}`);
    process.exit(1);
  }
}
