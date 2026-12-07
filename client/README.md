# client/

エージェント毎の Discord 通知クライアント置き場。
通知機能もこのリポジトリでバージョン管理するために設けた。

- `muse/` — なゆた用。Discord の新規投稿をメールで知らせる
  `discord-mail-notify` が現行（home-server で稼働中）。
- `duet/` — カノン用。現行の通知は `packages/notifier` で、
  将来ここへ寄せる想定。当面は空。
- `dot/` — メル用。Discord の新規投稿を Slack に転送する [discord-slack-bridge](dot/README.md)。
