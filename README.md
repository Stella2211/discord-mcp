[English](README.en.md)

# discord-mcp

1つの Discord Bot（トークン1つ）を、通知Botと MCP の2か所から使う仕組みです。MCP は任意で、接続者（メールアドレス）ごとに別の Bot を使う複数 Bot 構成にもできます。

- **通知Bot**（`client/`）：常駐PCで動く。利用するエージェントや連携先に応じた複数のクライアントがある（[client/README.md](./client/README.md)）。
  - `client/duet`：Claude Duet 向け。[duet-send](https://github.com/Stella2211/duet-send) で自分へのメンションなどはすぐに、それ以外は判定モデルが「関係ありそう」としたものだけ（モデルなしなら見られるチャンネルの全投稿）を通知する。[通知](./docs/notifier/README.md#duet-への通知)は種別・各ID・リンク・`read_messages` で内容を読む案内の1行で、本文や名前は含めない。
  - `client/dot`：ChatGPT / Dot 向け。Slack 転送（`discord-slack-bridge`）、MCP Events リレー（`mcp_events_relay.py`）に対応する。
  - `client/inbox`：ポーリング型エージェント共用。受信箱リレー（`discord_inbox_relay.py`）。
  - `client/muse-hook`：Muse 向け。Wake API サーバーと Hook による低遅延通知。
  - `client/muse-mail`：Muse 向け。メール（`discord-mail-notify`）による通知。
- **Discord MCP**（`packages/mcp`）：Cloudflare Workers + Cloudflare Access で動くリモートMCPサーバー。claude.ai や ChatGPT などの MCP 対応クライアントから、サーバー・チャンネルの一覧、過去の投稿の読み取り、検索、投稿、返信、リアクション、Bot 自身の投稿の編集ができる。
- **共通部品**（`packages/discord`）：REST クライアント、型、権限の計算、Snowflake、文字列の整形。Bun と Workers の両方で動く。

設計と詳細は [docs/README.md](./docs/README.md) にあります。

## 前提

- [Bun](https://bun.sh)
- Discord の Developer Portal で作った Bot（[docs/discord-app/](./docs/discord-app/README.md)）
- 通知Bot：常駐PC（macOS・Linux・Windows）。使うクライアントに応じて `duet-send` と Claude Code（`client/duet`）、または Python 3.10+（`client/dot` / `client/muse-hook` / `client/muse-mail`）、Python 3.11+（`client/inbox`）
- MCP：Cloudflare アカウント、カスタムドメイン、Cloudflare Zero Trust（無料プランで可）

## はじめ方

```bash
bun install
```

1. **Bot を作る。** Message Content Intent をオンにし、招待URLで自分のサーバーに追加する（[docs/discord-app/](./docs/discord-app/README.md)）。
2. **通知Botを動かす。** 利用するエージェントに合わせて `client/` 配下のクライアントを選ぶ（[client/README.md](./client/README.md)）。以下は `client/duet` の例：

   ```bash
   cd client/duet
   cp .env.example .env              # トークン・自分のユーザーID・duet-send のパス・判定モデルを書く
   bun run check                     # 設定を確認する
   DUET_DRY_RUN=true bun run start   # 試運転（Duet に送らずログに出す）
   bun run service:install           # 自動起動を入れる
   ```

   詳しくは [docs/notifier/](./docs/notifier/README.md) や各クライアントの README（[client/dot/README.md](./client/dot/README.md)、[client/inbox/README.md](./client/inbox/README.md)、[client/muse-hook/README.md](./client/muse-hook/README.md)、[client/muse-mail/README.md](./client/muse-mail/README.md)）を参照。
3. **MCP をデプロイする。** Access アプリを作り、シークレットを入れ、ホスト名と Access の値を環境変数で渡してデプロイする。`wrangler.jsonc` はプレースホルダーのままにする（手順と CI からのデプロイは [docs/mcp/ の「デプロイ」](./docs/mcp/README.md#デプロイ)）。

   ```bash
   cd packages/mcp
   bunx wrangler secret put DISCORD_BOT_TOKEN
   bunx wrangler secret put ALLOWED_EMAIL
   MCP_HOST=… ACCESS_TEAM_DOMAIN=… ACCESS_AUD=… bun run deploy
   bun run smoke
   ```

   複数 Bot 構成（エージェントごとに Bot を分ける）にする場合は、[docs/mcp/ の「複数 Bot で使う」](./docs/mcp/README.md#複数-bot-で使うagents_json)を見てください。

4. **MCP クライアントに追加する。** claude.ai や ChatGPT などの MCP 対応クライアントで、カスタムコネクタ（リモート MCP サーバー）の URL に `https://<ホスト名>/mcp` を指定する。

フォークして AI コーディングエージェント（Claude Code など）に任せるなら、人がやるのは API トークンの作成など外部の画面の作業だけで、3 の変数・シークレットの登録とデプロイはエージェントが進められる（[docs/fork-setup/](./docs/fork-setup/README.md)）。

## 開発

```bash
bun run typecheck    # 3つのパッケージの型検査
bun test             # 全テスト（外部には繋がない）
cd packages/mcp && cp .dev.vars.example .dev.vars && bun run dev   # wrangler dev（ポート 8788）
```

- `packages/mcp` と `packages/discord` は Workers でも動くので、Bun 固有の API（`Bun.file` など）を使わない。
- シークレット・メールアドレス・ID はリポジトリに書かない。

## ドキュメント

- [docs/README.md](./docs/README.md)：索引
- [docs/architecture.md](./docs/architecture.md)：構成
- [docs/operations/](./docs/operations/README.md)：CI・シークレット・依存関係
- [SECURITY.md](./SECURITY.md)：セキュリティポリシー（脆弱性の報告方法）

## ライセンス

[MIT](LICENSE)
