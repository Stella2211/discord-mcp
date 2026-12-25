// 複数 Bot のバインディング解決（vars の AGENTS_JSON と、Bot ごとのシークレット）。
// Access の接続者メールアドレスから「その人が使える Bot」を一意に決める。ツールの入力では Bot を選ばせない
// （選べると、他人の Bot の名前で送ることができてしまうため）。
// AGENTS_JSON が無ければ従来の単一 Bot 構成（DISCORD_BOT_TOKEN + ALLOWED_EMAIL）のまま動く。

export interface AgentBinding {
  id: string;
  // Access の JWT の email と照合する（小文字化済み）
  email: string;
  // トークンを読むシークレットの名前
  botTokenEnv: string;
  // 解決済みのトークン。参照先のシークレットが無い・空なら ""
  token: string;
  // トークンが入っていて使えるか。false のエージェントは接続を断る
  configured: boolean;
  // このエージェントが扱うサーバー。null なら vars の ALLOWED_GUILD_IDS に従う
  allowedGuilds: ReadonlySet<string> | null;
}

export type AgentsConfig =
  | { kind: "legacy" }
  | { kind: "agents"; agents: AgentBinding[] }
  | { kind: "invalid" };

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
// 参照できるのは Bot トークンのシークレットだけにする（ALLOWED_EMAIL などを「トークン」として読ませない）
const TOKEN_ENV_PATTERN = /^DISCORD_BOT_TOKEN_[A-Z0-9_]+$/;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/;
const SNOWFLAKE = /^\d{15,21}$/;

interface AgentEntry {
  id: string;
  email: string;
  botTokenEnv: string;
  allowedGuildIds?: string[];
}

// AGENTS_JSON の文字列を検査する。問題があれば理由（設定した人向け。秘密は含まない）、無ければ null。
// デプロイ前の検査（scripts/deploy-config.ts）と実行時の解決で同じものを使う
export function agentsJsonError(raw: string): string | null {
  const entries = parseEntries(raw);
  return typeof entries === "string" ? entries : null;
}

// 形が正しければエントリの列、問題があれば理由の文字列を返す。
// 理由は CI のログに出るので、設定した値（id・email・トークン名・サーバーID）を入れず、何番目かで示す
function parseEntries(raw: string): AgentEntry[] | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "JSON として読めない";
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { agents?: unknown }).agents)) {
    return "{ \"agents\": [...] } の形にする";
  }
  const list = (parsed as { agents: unknown[] }).agents;
  if (list.length === 0) return "agents が空";
  const ids = new Set<string>();
  const emails = new Set<string>();
  const tokenEnvs = new Set<string>();
  const entries: AgentEntry[] = [];
  for (const [index, item] of list.entries()) {
    const at = `agents[${index}]`;
    if (typeof item !== "object" || item === null) return "agents の要素がオブジェクトではない";
    const { id, email, botTokenEnv, allowedGuildIds } = item as Record<string, unknown>;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return "agent の id は小文字の英数字とハイフンにする";
    if (typeof email !== "string" || !EMAIL_PATTERN.test(email.trim())) return `${at} の email の形が違う`;
    if (typeof botTokenEnv !== "string" || !TOKEN_ENV_PATTERN.test(botTokenEnv)) {
      return `${at} の botTokenEnv は DISCORD_BOT_TOKEN_<大文字> の形にする`;
    }
    const lower = email.trim().toLowerCase();
    if (ids.has(id)) return `${at} の id が重複している`;
    if (emails.has(lower)) return `${at} の email が重複している`;
    if (tokenEnvs.has(botTokenEnv)) return `${at} の botTokenEnv が重複している`;
    if (allowedGuildIds !== undefined && (!Array.isArray(allowedGuildIds) || !allowedGuildIds.every((v) => typeof v === "string" && SNOWFLAKE.test(v)))) {
      return `${at} の allowedGuildIds はサーバーIDの配列にする`;
    }
    ids.add(id);
    emails.add(lower);
    tokenEnvs.add(botTokenEnv);
    entries.push({ id, email: lower, botTokenEnv, allowedGuildIds });
  }
  return entries;
}

// 環境からバインディングを解決する。AGENTS_JSON が壊れていれば invalid（呼び出し側が fail closed にする）
export function loadAgents(env: Env): AgentsConfig {
  const raw = env.AGENTS_JSON?.trim();
  if (!raw) return { kind: "legacy" };
  const entries = parseEntries(raw);
  if (typeof entries === "string") return { kind: "invalid" };
  const bag = env as unknown as Record<string, unknown>;
  const agents = entries.map((e): AgentBinding => {
    const value = bag[e.botTokenEnv];
    const token = typeof value === "string" ? value : "";
    return {
      id: e.id,
      email: e.email,
      botTokenEnv: e.botTokenEnv,
      token,
      configured: token.length > 0,
      // 未指定だけが全体設定を継承する。明示した空配列はすべてのサーバーを拒否する。
      allowedGuilds: e.allowedGuildIds === undefined ? null : new Set(e.allowedGuildIds),
    };
  });
  return { kind: "agents", agents };
}

export function findAgent(agents: readonly AgentBinding[], email: string): AgentBinding | undefined {
  return agents.find((a) => a.email === email);
}
