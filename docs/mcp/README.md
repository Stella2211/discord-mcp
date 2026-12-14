# Discord MCP（packages/mcp）

Cloudflare Workers で動くリモートMCPサーバー。claude.ai のカスタムコネクタとして使い、Bot の権限の範囲で Discord を読み書きする。認証は Cloudflare Access の Managed OAuth と、Worker 側の JWT 検査。

## ツール

| ツール | 内容 | 種類 |
| --- | --- | --- |
| `list_guilds` | Bot が入っているサーバー（guild_id と名前） | 読み取り |
| `list_channels` | チャンネルと進行中のスレッド。Bot が読めるか・送れるか・リアクションできるか。既定では Bot から見えないチャンネルを出さない（`include_hidden: true` で出す） | 読み取り |
| `read_messages` | チャンネル／スレッドのメッセージ（古い順、1〜100件、before/after/around。添付はID・名前・種類・サイズ、添付・埋め込みの画像は従来どおりURLも返す） | 読み取り |
| `search_messages` | サーバー内の検索（語・投稿者・チャンネル・メンション・添付の種類・日付、25件ずつ。添付メタデータと画像の URL も付く） | 読み取り |
| `get_attachment` | 指定メッセージの添付一覧、または添付ID1件の期限付きDiscord CDN URL（動画・PDFなども可） | 読み取り |
| `send_message` | チャンネル／スレッドに投稿 | 書き込み |
| `reply_to_message` | 特定のメッセージに返信（返信先の投稿者への通知はオン・オフできる） | 書き込み |
| `edit_message` | Bot 自身の投稿の本文を丸ごと置き換える（他人の投稿は編集できない） | 書き込み |
| `add_reaction` | リアクションを1つ付ける（Unicode の絵文字かカスタム絵文字） | 書き込み |

- 送信系で通知（メンション）が届くのは `mention_user_ids` に書いた人と、返信先の投稿者（`mention_author`）だけ。本文に `@everyone` やロールを書いても通知されない。
- 添付を入手するには `read_messages` または `search_messages` で添付IDを確認し、`get_attachment` に `channel_id`・`message_id`・`attachment_id` を渡します。IDが不明なら `get_attachment` の `attachment_id` を省略すると添付一覧を取得できます。ファイル本体は返しません。利用するクライアントでURLから取得してください。失効したら同じ添付を再取得し、URLは関係者以外へ共有しないでください。

- 検索で 202（code 110000、索引を作っている途中）が返ったときは、何秒待てばよいかを伝える結果を返す。
- Discord の利用者が書いたもの（本文・名前）は `<untrusted_discord>` の区切りの内側に置く。

## セットアップ

リポジトリの `wrangler.jsonc` は、ホスト名（`discord-mcp.example.com`）と Access の値（空）がプレースホルダーになっている。実際の値はコミットせず、デプロイのときに入れる。

| 環境変数 | 中身 | 置き換える場所（wrangler.jsonc のキー） |
| --- | --- | --- |
| `MCP_HOST` | MCP を置くホスト名（例: `discord-mcp.<自分のドメイン>`）。Cloudflare にあるゾーンのサブドメイン | `routes[0].pattern` と `vars.MCP_HOST` |
| `ACCESS_TEAM_DOMAIN` | Zero Trust のチームドメイン（`<チーム名>.cloudflareaccess.com`） | `vars.ACCESS_TEAM_DOMAIN` |
| `ACCESS_AUD` | Access アプリの AUD タグ | `vars.ACCESS_AUD` |

Access の値が空のままだと `/mcp` は 500 を返す（fail closed）。

Worker が読む値は次のとおり。

| 名前 | 種類 | 中身 |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | シークレット | Bot のトークン |
| `ALLOWED_EMAIL` | シークレット | Access で許可した自分のメールアドレス（`AGENTS_JSON` を使う構成では使わない） |
| `AGENTS_JSON` | `vars`（任意）。CI ではリポジトリ変数でも渡せる | 複数 Bot 構成のバインディング（JSON）。空なら従来の単一 Bot 構成。下の「複数 Bot で使う」 |
| `DISCORD_BOT_TOKEN_<ID>` | シークレット | `AGENTS_JSON` の `botTokenEnv` が指す、Bot ごとのトークン |
| `MCP_HOST` / `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | `vars`（上の表） | ホスト名と Access の値 |
| `ALLOWED_GUILD_IDS` | `vars`（任意）。CI ではリポジトリ変数でも渡せる | 扱うサーバーを限る（カンマ区切り。空なら Bot が入っている全サーバー） |
| `DEV_BYPASS_ACCESS` | `.dev.vars` | `1` で localhost / 127.0.0.1 宛てだけ Access の検査を飛ばす（`wrangler dev` 用。既定は無効） |
| `DEV_AGENT_ID` | `.dev.vars`（任意） | `DEV_BYPASS_ACCESS` のときに使う Bot（`AGENTS_JSON` の agent の `id`）。無ければ単一 Bot |
| `SMOKE_HOST` | `bun run smoke` の環境変数 | 疎通確認の対象のホスト名。無ければ `wrangler.deploy.jsonc` の `MCP_HOST` |

Access アプリの作成（2・3）、シークレット（5）、CI の変数・シークレットは、`cd packages/mcp && bun run setup` でまとめてできる（IdP の選択と Instant authentication はダッシュボードのまま。[fork-setup/](../fork-setup/README.md)）。手で進めるときは次のとおり。

1. 使うホスト名を決める。
2. Cloudflare Zero Trust で self-hosted の Access アプリを作り、そのホスト名（パスなし）を保護する：
   - ポリシーは自分のメールアドレス1件だけを Allow（複数 Bot 構成では、エージェントごとのメールアドレスを全部 Allow に入れる）。IdP は好きなもの（GitHub など）を使い、IdP が1つなら Instant authentication をオンにする。
   - Managed OAuth を有効にして DCR をオン。Allowed redirect URIs に `https://claude.ai/api/mcp/auth_callback` と `https://claude.com/api/mcp/auth_callback`。
3. チームドメインと、Access アプリの AUD タグを控える。
4. 扱うサーバーを限るなら `vars.ALLOWED_GUILD_IDS` にサーバーIDをカンマ区切りで書く。ID をコミットしたくないときは、環境変数（CI ならリポジトリ変数）`ALLOWED_GUILD_IDS` で渡す。空なら `wrangler.jsonc` の値のまま。
5. シークレットを入れる（値はプロンプトに入力する）：

   ```bash
   cd packages/mcp
   bunx wrangler secret put DISCORD_BOT_TOKEN   # 通知Botと同じトークン
   bunx wrangler secret put ALLOWED_EMAIL       # Access で許可した自分のメールアドレス
   ```

   複数 Bot 構成ではシークレットの入れ方が変わる。下の「複数 Bot で使う」を見てください。

6. 下の「デプロイ」のとおりにデプロイし、続けて `bun run smoke`。
7. claude.ai のコネクタで、URL `https://<ホスト名>/mcp` のカスタムコネクタを追加し、ブラウザでログインする。
8. ツールの権限：読み取りの5つは Always allow、書き込みの4つは Needs approval にするのがおすすめ（Bot の名前で投稿されるため）。

## 複数 Bot で使う（AGENTS_JSON）

複数のエージェント（AI）に、それぞれ専用の Bot の名前で投稿させたいときの構成。`vars` の `AGENTS_JSON` に「メールアドレス → Bot」の対応を書くと、接続者のメールアドレスから使う Bot が一意に決まる。Bot はツールの入力では選べないので、他のエージェントの Bot の名前で送ることはできない。`AGENTS_JSON` が空なら、従来どおり単一 Bot（`DISCORD_BOT_TOKEN` + `ALLOWED_EMAIL`）で動く。

```json
{"agents":[{"id":"agent-a","email":"agent-a@example.com","botTokenEnv":"DISCORD_BOT_TOKEN_AGENT_A","allowedGuildIds":["123456789012345678"]},{"id":"agent-b","email":"agent-b@example.com","botTokenEnv":"DISCORD_BOT_TOKEN_AGENT_B"}]}
```

| キー | 内容 |
| --- | --- |
| `id` | エージェントの識別子（小文字の英数字とハイフン）。ログに出る |
| `email` | そのエージェントが Access で使うメールアドレス。JWT の `email` と小文字化して照合する |
| `botTokenEnv` | その Bot のトークンを入れたシークレットの名前（`DISCORD_BOT_TOKEN_<大文字>` の形だけを受け付ける） |
| `allowedGuildIds` | 任意。そのエージェントが扱うサーバーの ID。未指定なら `ALLOWED_GUILD_IDS` に従う。空配列ならすべてのサーバーを拒否する。不正な型や ID は設定エラー |

手順：

1. エージェントごとに Discord の Bot を作り、使わせるサーバーに招待する（Bot の作り方は [docs/discord-app/](../discord-app/README.md)）。
2. Access アプリのポリシーの Allow に、エージェントごとのメールアドレスを全部入れる。
3. Bot ごとにトークンをシークレットへ入れる：

   ```bash
   bunx wrangler secret put DISCORD_BOT_TOKEN_AGENT_A
   bunx wrangler secret put DISCORD_BOT_TOKEN_AGENT_B
   ```

4. デプロイのときに環境変数 `AGENTS_JSON` を渡す（`bun run deploy` が形を検査し、壊れていればデプロイせずに止まる）。手元の `wrangler.jsonc` に直接書いてもよいが、値はプレースホルダー扱いなのでコミットしないこと。

   ```bash
   MCP_HOST=… ACCESS_TEAM_DOMAIN=… ACCESS_AUD=… AGENTS_JSON='{"agents":[…]}' bun run deploy
   ```

決まり：

- バインディングに無いメールアドレスは 403。参照先のシークレットが無い・空のエージェントも 403。
- `AGENTS_JSON` が壊れている（JSON として読めない、`id`・`email`・`botTokenEnv` の重複、`botTokenEnv` や `allowedGuildIds` の形式が違う）場合は全体が 500 になる（fail closed）。
- `AGENTS_JSON` を使う構成では `ALLOWED_EMAIL` は使わない。
- ログにはエージェントの `id` が入る（メールアドレスは入らない）。
- `list_guilds` の結果に、いま動いている Bot の名前と `user_id` が出る。エージェントが自分の名義を確かめるのに使える。
- ローカル開発では `.dev.vars` に `AGENTS_JSON` と各トークンを書き、`DEV_AGENT_ID` に agent の `id` を書くとその Bot で動く（`DEV_BYPASS_ACCESS=1` のときだけ）。

## デプロイ

デプロイは必ず `bun run deploy` で行う。`scripts/deploy-config.ts` が環境変数 `MCP_HOST`・`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` の値を確認し、それを入れた `wrangler.deploy.jsonc`（`wrangler.jsonc` と同じフォルダ、git には入らない）を作って `wrangler deploy --config wrangler.deploy.jsonc` する。値が欠けているか例のままなら、何もデプロイせずに止まる。`bunx wrangler deploy` を直接使うと、プレースホルダーの `wrangler.jsonc` がそのまま本番に上がるので使わない。

- **手元から**：

  ```bash
  cd packages/mcp
  MCP_HOST=… ACCESS_TEAM_DOMAIN=… ACCESS_AUD=… bun run deploy
  bun run smoke
  ```

- **CI から**：GitHub のリポジトリ変数（Settings → Secrets and variables → Actions → Variables）に `MCP_HOST`・`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` を入れ、`DEPLOY_MCP` を `true` にする。`main` への push（または `main` での手動実行 `workflow_dispatch`）で同じ `bun run deploy` が走り、続けて `SMOKE_HOST` に `MCP_HOST` を渡してスモークテストを走らせる。3つのどれかが空なら、デプロイとスモークテストを飛ばして警告を出す（ジョブは成功のまま、本番は前の版のまま）。任意のリポジトリ変数 `ALLOWED_GUILD_IDS`・`AGENTS_JSON` も、入れればそのままデプロイに渡る（`AGENTS_JSON` が空なら従来の単一 Bot 構成のまま）。シークレットなどは [運用](../operations/README.md)。
- `bun run smoke` は `SMOKE_HOST` が無ければ `wrangler.deploy.jsonc` の `vars.MCP_HOST` を見る。例のホスト名のままなら問い合わせずに止まる。

## 注意

- Workers からは REST だけを使う（Gateway には繋がない）。Durable Object も使わない。重い処理はないので Workers の無料プランで足りる見込みだが、CPU 時間はデプロイ後にダッシュボードで確認する。
- `*.workers.dev` とプレビューURLは無効。カスタムドメインだけで受ける。
- 要件は [requirements.md](./requirements.md)、実装は [implementations.md](./implementations.md)。
