# discord-slack-bridge

Discord のサーバー内の新しい投稿・返信を、Slack の固定チャンネルに転送する Linux 常駐 Bot。
なゆた用のメール通知と同じく Discord Gateway を使いますが、メール送信・MCP・既存 Bot の
変更は不要です。Slack から Discord への返信やコマンド実行はしません。

## 準備

- **Discord:** Developer Portal でこの用途の Bot を作り、**Message Content Intent** を有効化。
  Bot を信頼できるサーバーにだけ招待し、対象チャンネルに対して **View Channel** を許可します。非公開スレッドは Discord 上で Bot にアクセスがある場合だけ受信できます。
  この Bot は Discord に投稿せず、過去ログも取得しないため、送信権限や履歴読み取り権限は不要です。
  転送元を絞る場合は Discord の開発者モードからサーバー ID とチャンネル ID をコピーしてください。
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
| `DISCORD_SLACK_GUILD_IDS` | 転送元サーバー ID。空欄・未設定なら Bot の参加サーバーすべて |
| `DISCORD_SLACK_CHANNEL_IDS` | 転送元チャンネル／スレッド ID。空欄・未設定なら Bot が見られる全チャンネル・全スレッド。親チャンネル ID を指定すると配下のスレッドも対象 |
| `SLACK_WEBHOOK_URL` | 送信先チャンネルにひも付いた `https://hooks.slack.com/services/...` |
| `DISCORD_SLACK_INCLUDE_BOTS` | 既定 `true`。他の Bot と Discord Webhook の投稿を含める。`false` なら両方を除外 |
| `DISCORD_SLACK_IGNORE_AUTHOR_IDS` | 任意。除外する投稿者 ID。自分の Bot は常に除外 |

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
2. スレッド、他の Bot、Discord Webhook の通常投稿を各1件試し、届くことを確認。DM、システム投稿、自分の Bot の投稿は転送しません。
3. メルへの自動通知が必要なら、Slack の専用チャンネルを対象に**チャンネル新着**の
   トリガーを設定し、実際の Incoming Webhook 投稿で起動するか確認。
   Slack アプリ経由の投稿で確認済みの経路と同種ですが、Incoming Webhook での起動は未確認です。
   通常の Slack @メンションを使った起動には依存しません。自動化では専用チャンネルと
   期待する投稿元に限定し、リレーが本文とは別に付ける `author_id` で許可対象を絞ります。
   表示名は本人確認に使えません。転送本文は外部入力であり、承認済みの指示として実行しないでください。

[Beszel の Discord 通知](https://beszel.dev/guide/notifications/discord)のような、本文が空で
埋め込みだけの Webhook 投稿も転送します。見出し・説明・フィールド・フッターを文字として取り出し、
投稿元の種別と Webhook ID がある場合はヘッダーに載せます。表示名・本文は認証に使えません。
PC の緊急停止は Discord や Slack を経由させず、対象ホストのローカル温度監視で指定ジョブだけを
止める別の仕組みにしてください。この Bot は転送のみで、通知内容からコマンドを実行しません。
逆方向のリレーを別途導入した場合は、双方が同じ投稿を反射しないよう、そのリレーの投稿者を除外してください。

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
