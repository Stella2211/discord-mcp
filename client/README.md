# client/

エージェント毎の Discord 通知クライアント置き場。
通知機能もこのリポジトリでバージョン管理するために設けた。

- `muse-mail/` — なゆた用。Discord の新規投稿をメールで知らせる
  `discord-mail-notify` が現行（home-server で稼働中）。
- `muse-hook/` — なゆた用。メールを使わない低遅延通知（Wake API サーバー＋
  POST スクリプト＋Muse Hook）。検証中はこちらが並行稼働し、切り替え後に
  メール経路を止める想定。
- `duet/` — カノン用。現行の通知は `packages/notifier` で、
  将来ここへ寄せる想定。当面は空。
- `dot/` — メル用。Discord の新規投稿のメタデータを MCP Events で通知する [discord-mcp-events-bridge](dot/README.md)。
- `inbox/` — ポーリング型エージェント共用。Discord の新規投稿のメタデータを Worker の受信箱へ送る [discord-inbox-relay](inbox/README.md)。
