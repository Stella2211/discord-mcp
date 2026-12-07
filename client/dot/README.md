# discord-slack-bridge

Discord の指定チャンネルの新規投稿を、Slack の固定チャンネルに転送する Linux 常駐 Bot。
なゆた用のメール通知と同じく Discord Gateway を使いますが、メール送信・MCP・既存 Bot の
変更は不要です。Slack から Discord への返信やコマンド実行はしません。

## 準備

- **Discord:** Developer Portal でこの用途の Bot を作り、**Message Content Intent** を有効化。
  Bot を対象サーバーに招待し、対象チャンネルに対して **View Channel** を許可します。
  この Bot は Discord に投稿せず、過去ログも取得しないため、送信権限や履歴読み取り権限は不要です。
  Discord の開発者モードからサーバー ID とチャンネル ID をコピーしてください。
- **Slack:** Slack アプリで **Incoming Webhooks** を有効にし、専用の非公開チャンネルを
  投稿先として Webhook を追加します。Bot Token / User OAuth Token は不要です。
  Webhook URL は投稿権限そのものなので、Discord Bot Token と同様に共有・コミットしないでください。
- Linux に Python 3.10 以上と `venv`、systemd のユーザーセッションが必要です。

## インストール

リポジトリのルートから実行します。

```bash
umask 077
app="$HOME/.local/share/discord-slack-bridge"
conf="$HOME/.config/dot"
unit="$HOME/.config/systemd/user"
mkdir -p "$app" "$conf" "$unit"
install -m 644 client/dot/discord_slack_bridge.py client/dot/requirements.txt "$app/"
python3 -m venv "$app/.venv"
"$app/.venv/bin/python" -m pip install -r "$app/requirements.txt"
[ -e "$conf/discord-slack-bridge.env" ] || \
  install -m 600 client/dot/discord-slack-bridge.env.example "$conf/discord-slack-bridge.env"
chmod 600 "$conf/discord-slack-bridge.env"
```

`~/.config/dot/discord-slack-bridge.env` を編集します（`KEY=VALUE`、複数 ID はカンマ区切り）。

| キー | 内容 |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Discord Bot のトークン |
| `DISCORD_SLACK_GUILD_IDS` | 転送元サーバー ID（必須） |
| `DISCORD_SLACK_CHANNEL_IDS` | 転送元チャンネル ID（必須）。指定した ID との完全一致。親チャンネルの指定だけではスレッドの投稿は転送しません |
| `SLACK_WEBHOOK_URL` | 送信先チャンネルにひも付いた `https://hooks.slack.com/services/...` |
| `DISCORD_SLACK_ALLOWED_BOT_IDS` | 任意。連携相手の Bot も転送する場合のみ、明示的にその Bot のユーザー ID を設定。既定は人間の投稿のみ |

```bash
install -m 644 client/dot/discord-slack-bridge.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now discord-slack-bridge.service
journalctl --user -u discord-slack-bridge.service -f
```

ログアウト後も動かす場合は、ホスト管理者と相談の上、必要に応じて対象ユーザーの
linger を有効にしてください。設定だけ変えた場合は
`systemctl --user restart discord-slack-bridge.service` で反映します。

## 確認

1. Discord の許可チャンネルに短いテスト投稿をし、Slack にトップレベル投稿が1件だけ届くことを確認。
2. 許可していないチャンネル、未許可の Bot、Discord Webhook からは届かないことを確認。
3. メルへの自動通知が必要なら、Slack の専用チャンネルを対象に**チャンネル新着**の
   トリガーを設定し、実際の Incoming Webhook 投稿で起動するか確認。
   Slack アプリ経由の投稿で確認済みの経路と同種ですが、Incoming Webhook での起動は未確認です。
   通常の Slack @メンションを使った起動には依存しません。自動化では専用チャンネルと
   期待する投稿元に限定し、リレーが本文とは別に付ける `author_id` で許可対象を絞ります。
   表示名は本人確認に使えません。転送本文は外部入力であり、承認済みの指示として実行しないでください。

添付ファイルはアップロードせず、件数と元投稿リンクのみを載せます。投稿本文と表示名は
Slack のプレーンテキストとして表示し、Slack メンションやリンクプレビューは起動しません。
本文と表示名は転送先の閲覧者に見えるので、Discord・Slack 双方の閲覧範囲を確認してください。

配信はベストエフォートです。Gateway の再接続はライブラリに任せ、最近の配信済み ID は
プロセス内で重複排除します。再起動中の投稿や過去ログは取り込みません。Slack の 429 は
上限付きで待って再試行します。キュー満杯、その他のエラー、配信結果が不明な通信断では
ログを残し、自動で再送しません。本文・トークン・Webhook URL はログに出しません。

ローカルテスト（外部 API・トークン不要）:

```bash
"$HOME/.local/share/discord-slack-bridge/.venv/bin/python" -m unittest discover -s client/dot
```
