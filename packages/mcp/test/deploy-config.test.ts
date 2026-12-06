import { describe, expect, test } from "bun:test";
import { applyDeployValues, DEPLOY_CONFIG, normalizeGuildIds, validate } from "../scripts/deploy-config";

const values = { MCP_HOST: "mcp.my-domain.test", ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "abc123def456" };

describe("deploy-config", () => {
  test("同梱の wrangler.jsonc のプレースホルダーを全部置き換え、ほかは変えない", async () => {
    const text = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    const out = applyDeployValues(text, values);
    expect(out).not.toContain("example.com");
    expect(out).toContain(`"pattern": "mcp.my-domain.test", "custom_domain": true`);
    expect(out).toContain(`"MCP_HOST": "mcp.my-domain.test"`);
    expect(out).toContain(`"ACCESS_TEAM_DOMAIN": "team.cloudflareaccess.com"`);
    expect(out).toContain(`"ACCESS_AUD": "abc123def456"`);
    expect(out).toContain(`"ALLOWED_GUILD_IDS": ""`);
    expect(out.split("\n").length).toBe(text.split("\n").length);
  });

  test("deploy スクリプトは生成した設定でデプロイし、wrangler.jsonc をそのまま使わない", async () => {
    // mcp の型は Workers の Blob を使うので BunFile.json() が無い。text() を読んで JSON.parse する
    const pkg = JSON.parse(await Bun.file(new URL("../package.json", import.meta.url)).text()) as { scripts: Record<string, string> };
    const deploy = pkg.scripts.deploy!;
    expect(deploy.startsWith("bun run scripts/deploy-config.ts && ")).toBe(true);
    expect(deploy).toContain(`wrangler deploy --config ${DEPLOY_CONFIG}`);
    // 生成物は wrangler.jsonc と同じフォルダ（main などの相対パスがそのまま通る）で、git に入らない
    expect(DEPLOY_CONFIG).not.toContain("/");
    const ignore = await Bun.file(new URL("../../../.gitignore", import.meta.url)).text();
    expect(ignore.split("\n")).toContain(`packages/mcp/${DEPLOY_CONFIG}`);
  });

  test("足りない値は名前を挙げて断る", () => {
    expect(() => validate({ MCP_HOST: "mcp.my-domain.test", ACCESS_TEAM_DOMAIN: " ", ACCESS_AUD: undefined })).toThrow(
      "ACCESS_TEAM_DOMAIN, ACCESS_AUD",
    );
  });

  test("例のホスト名や、JSON を壊す値は断る", () => {
    expect(() => validate({ ...values, MCP_HOST: "discord-mcp.example.com" })).toThrow();
    expect(() => validate({ ...values, MCP_HOST: 'a.test", "x": "y' })).toThrow();
    expect(() => validate({ ...values, ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com" })).toThrow();
    expect(() => validate({ ...values, ACCESS_AUD: 'abc"' })).toThrow();
    expect(validate({ ...values, ACCESS_AUD: " abc123 " }).ACCESS_AUD).toBe("abc123");
  });

  test("AGENTS_JSON は形を検査し、正しければ生成物に JSON 文字列として入れる", async () => {
    const agents = JSON.stringify({ agents: [{ id: "agent-a", email: "a@example.com", botTokenEnv: "DISCORD_BOT_TOKEN_AGENT_A" }] });
    const v = validate({ ...values, AGENTS_JSON: agents });
    expect(v.AGENTS_JSON).toBe(agents);
    const text = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    const out = applyDeployValues(text, v);
    expect(out).toContain('\\"agent-a\\"');
    expect(out).toContain("a@example.com");
    expect(out.split("\n").length).toBe(text.split("\n").length);
    // AGENTS_JSON を渡さなければプレースホルダーのまま
    expect(applyDeployValues(text, values)).toContain('"AGENTS_JSON": ""');
  });

  test("壊れた AGENTS_JSON はデプロイ前に断る", () => {
    expect(() => validate({ ...values, AGENTS_JSON: "{oops" })).toThrow("AGENTS_JSON");
    const bad = JSON.stringify({ agents: [{ id: "a", email: "a@example.com", botTokenEnv: "ALLOWED_EMAIL" }] });
    expect(() => validate({ ...values, AGENTS_JSON: bad })).toThrow("AGENTS_JSON");
  });

  test("キーが無い・重複している設定は書き換えない", () => {
    expect(() => applyDeployValues(`{ "MCP_HOST": "" }`, values)).toThrow("pattern");
    const twice = `"pattern": "a", "pattern": "b", "MCP_HOST": "", "ACCESS_TEAM_DOMAIN": "", "ACCESS_AUD": ""`;
    expect(() => applyDeployValues(twice, values)).toThrow("2 か所");
  });

  test("ALLOWED_GUILD_IDS が無い・空なら、wrangler.jsonc の値をそのまま使う", async () => {
    const text = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    for (const v of [undefined, "", "  ", " , "]) {
      const checked = validate({ ...values, ALLOWED_GUILD_IDS: v });
      expect("ALLOWED_GUILD_IDS" in checked).toBe(false);
      expect(applyDeployValues(text, checked)).toBe(applyDeployValues(text, values));
    }
  });

  test("ALLOWED_GUILD_IDS があれば vars に入れ、ほかは変えない", async () => {
    const text = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    const checked = validate({ ...values, ALLOWED_GUILD_IDS: " 100000000000000001 , 100000000000000002," });
    expect(checked.ALLOWED_GUILD_IDS).toBe("100000000000000001,100000000000000002");
    const out = applyDeployValues(text, checked);
    expect(out).toContain(`"ALLOWED_GUILD_IDS": "100000000000000001,100000000000000002"`);
    expect(out).toContain(`"ACCESS_AUD": "abc123def456"`);
    expect(out.split("\n").length).toBe(text.split("\n").length);
  });

  test("ALLOWED_GUILD_IDS の形式が正しくなければ断る", () => {
    expect(() => normalizeGuildIds("abc")).toThrow("ALLOWED_GUILD_IDS");
    expect(() => normalizeGuildIds("100000000000000001,12345")).toThrow();
    expect(() => normalizeGuildIds('100000000000000001", "x": "y')).toThrow();
    expect(() => validate({ ...values, ALLOWED_GUILD_IDS: "1000000000000000011000" })).toThrow();
  });

  test("ALLOWED_GUILD_IDS のキーが無い設定では、値があるときだけ失敗する", () => {
    const noGuilds = `"pattern": "a", "MCP_HOST": "", "ACCESS_TEAM_DOMAIN": "", "ACCESS_AUD": ""`;
    expect(() => applyDeployValues(noGuilds, values)).not.toThrow();
    expect(() => applyDeployValues(noGuilds, { ...values, ALLOWED_GUILD_IDS: "100000000000000001" })).toThrow("ALLOWED_GUILD_IDS");
  });
});
