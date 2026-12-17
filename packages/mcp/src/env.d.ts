// wrangler.jsonc の vars は `bun run cf-typegen` で生成される Cloudflare.Env に入る。
// シークレットは wrangler.jsonc に現れないので、ここで補う。
declare namespace Cloudflare {
  interface Env {
    DISCORD_BOT_TOKEN: string;
    ALLOWED_EMAIL: string;
    MCP_EVENTS_RELAY_TOKEN?: string;
    MCP_INBOX_RELAY_TOKENS?: string;
    MCP_INBOX_READ_TOKENS?: string;
    MCP_EVENTS_AGENT_ID?: string;
    MCP_EVENTS_BRIDGE_HOST?: string;
    DEV_BYPASS_ACCESS?: string;
    // ローカル開発で AGENTS_JSON 構成の Bot を選ぶ（DEV_BYPASS_ACCESS と併用。本番のホスト名では効かない）
    DEV_AGENT_ID?: string;
    // AGENTS_JSON の botTokenEnv が指す Bot ごとのトークン（DISCORD_BOT_TOKEN_<ID>）は名前が変わるのでここには書かない。
    // 解決は src/agents.ts が env を Record として読んで行う
  }
}

// wrangler types は global の Env に Cloudflare.Env を継承させないので、ここで結ぶ
interface Env extends Cloudflare.Env {}
