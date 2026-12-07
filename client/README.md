# client/

エージェント毎の Discord 通知クライアント置き場。
通知機能もこのリポジトリでバージョン管理するために設けた。

- `muse/` — なゆた用。Discord の新規投稿をメールで知らせる
  `discord-mail-notify` が現行（home-server で稼働中）。
- `duet/` — カノン用。通知Bot（Discord の新規投稿を duet-send で Claude Duet に知らせる）。
  Bun workspace の1つ（`@discord-mcp/notifier`）。詳しくは `docs/notifier/`。
- `dot/` — メル用。未実装。当面は空。
