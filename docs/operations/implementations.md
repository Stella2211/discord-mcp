# 実装：運用

| ファイル | 役割 |
| --- | --- |
| `.github/workflows/ci.yml` | 検査（typecheck・test）と、条件付きの MCP のデプロイの呼び出し（デプロイ先の値はリポジトリ変数から） |
| `.github/workflows/deploy-mcp.yml` | MCP のデプロイ・スモークテスト。設定値は `secrets` として受け取り、ログではマスクする |
| `renovate.json` | 依存の更新の設定 |
| `bunfig.toml` | `minimumReleaseAge`（7日） |
| `.bun-version` | CI とデプロイで使う bun の版 |
| `.gitignore` | `.env*`・`.dev.vars*`（例のファイルを除く）、`node_modules`、`.wrangler`、`packages/mcp/wrangler.deploy.jsonc` |
| `packages/mcp/scripts/deploy-config.ts` | `bun run deploy` の前半。`wrangler.jsonc` のプレースホルダーを環境変数の値に置き換えた `wrangler.deploy.jsonc` を作る（値の形と、各キーが1か所だけあることを確認する） |
| `packages/mcp/scripts/smoke.ts` | デプロイ後の疎通確認 |
| `packages/mcp/scripts/setup-fork.ts` | フォークのセットアップ（`bun run setup`）。Access アプリと、Actions の変数・シークレット、Worker のシークレットを入れる（[fork-setup/](../fork-setup/README.md)） |
