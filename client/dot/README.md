# discord-slack-bridge

Discord のサーバー内の新しい投稿・返信を、Slack の指定チャンネルに転送する Linux 常駐 Bot。
なゆた用のメール通知と同じく Discord Gateway を使いますが、メール送信・MCP・既存 Bot の
変更は不要です。Slack から Discord への返信やコマンド実行はしません。

## 準備

- **Discord:** Developer Portal でこの用途の Bot を作り、**Message Content Intent** を有効化。
  Bot を信頼できるサーバーにだけ招待し、対象チャンネルに対して **View Channel** を許可します。非公開スレッドは Discord 上で Bot にアクセスがある場合だけ受信できます。
  この Bot は Discord に投稿せず、過去ログも取得しないため、送信権限や履歴読み取り権限は不要です。
  転送元を絞る場合は Discord の開発者モードからサーバー ID とチャンネル ID をコピーしてください。
- **Slack（即時通知の検証用）:** Slack アプリの **OAuth & Permissions** で Bot Token Scope の `chat:write` を
  追加し、ワークスペースにインストール（既存アプリなら再インストール）します。Bot を専用の通知チャンネルに
  招待し、**Bot User OAuth Token**（`xoxb-…`）とチャンネル ID を控えます。User OAuth Token は使いません。
  Dot の新着トリガーを使う場合は ChatGPT アプリも同じチャンネルに参加させます。
- **Slack（従来方式）:** Incoming Webhook による転送もそのまま使えます。Webhook で Slack に転送できても、
  Dot の新着トリガーが起動しない場合は `chat.postMessage` を試してください。
  Bot トークンも Webhook URL も投稿権限そのものなので、共有・コミットしないでください。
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
| `DISCORD_SLACK_GUILD_IDS` | 単一転送先モードの転送元サーバー ID。空欄・未設定なら Bot の参加サーバーすべて |
| `DISCORD_SLACK_GUILD_CHANNELS` | サーバーごとに転送先を選ぶ JSON オブジェクト。`chat.postMessage` 専用。指定しない場合は従来どおり |
| `DISCORD_SLACK_CHANNEL_IDS` | 転送元チャンネル／スレッド ID。空欄・未設定なら Bot が見られる全チャンネル・全スレッド。親チャンネル ID を指定すると配下のスレッドも対象 |
| `SLACK_BOT_TOKEN` | API 方式の場合は `xoxb-…` を設定 |
| `SLACK_CHANNEL_ID` | API 方式の転送先チャンネル ID（`C…` または `G…`） |
| `SLACK_WEBHOOK_URL` | 従来方式のみ、転送先の `https://hooks.slack.com/services/…` |
| `DISCORD_SLACK_INCLUDE_BOTS` | 既定 `true`。他の Bot と Discord Webhook の投稿を含める。`false` なら両方を除外 |
| `DISCORD_SLACK_IGNORE_AUTHOR_IDS` | 任意。除外する投稿者 ID。自分の Bot は常に除外 |

API 方式では `SLACK_BOT_TOKEN` と `SLACK_CHANNEL_ID` の両方を設定し、
`SLACK_WEBHOOK_URL` は空欄にします。従来方式では逆に Webhook URL だけを設定します。
両方式を同時に設定するとエラーになり、自動切替や二重送信はしません。
既存環境の更新では、上の `install -m 644` で Python ファイルを更新してから、設定を変更しサービスを再起動します。
今回の API 対応に依存関係の追加はないので、既存の仮想環境はそのまま使えます。

### サーバーごとに転送先を分ける

`DISCORD_SLACK_GUILD_CHANNELS` のキーに Discord のサーバー ID、値に配送先 Slack のチャンネル ID を文字列で設定します。転送用 Slack Bot を各転送先に招待し、`SLACK_BOT_TOKEN` は共通で使います。以下は systemd の環境ファイルの例です。ID のプレースホルダーを置き換えてください。

```dotenv
DISCORD_SLACK_GUILD_CHANNELS='{"<DiscordサーバーAのID>":"<SlackチャンネルAのID>","<DiscordサーバーBのID>":"<SlackチャンネルBのID>"}'
DISCORD_SLACK_GUILD_IDS=
DISCORD_SLACK_CHANNEL_IDS=
DISCORD_SLACK_INCLUDE_BOTS=true
SLACK_CHANNEL_ID=
SLACK_WEBHOOK_URL=
```

- ルート表にないサーバーの投稿は転送しません。転送不能でも他の Slack チャンネルに送らず、失敗として記録します。
- `DISCORD_SLACK_GUILD_IDS` を併用する場合はルート表のキーと同じ一覧にします。同じサーバーの二重指定、同じ転送先の使い回し、固定転送先との併用は起動時に拒否します。
- `DISCORD_SLACK_CHANNEL_IDS` を空欄にすると、各サーバーで Bot の見える全チャンネルとスレッドの新着が対象です。自分の投稿・DM・システム投稿は従来どおり除外します。Discord のロールとチャンネル権限、および各 Slack チャンネルの閲覧者を確認してから有効にしてください。
- 各 Slack 転送先に Dot の新着トリガーを設定し、そのルールで想定する Discord サーバー ID と Slack の転送用 Bot を照合してください。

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
   トリガーを設定し、Discord で `MEL_REALTIME_TEST` とだけ書いた新規投稿を送ります。
   API 方式で Discord → Slack の転送と、Dot がイベントで起動することを別々に確認します。
   `chat.postMessage` でも Bot Token 経由の実環境での起動は未検証のため、Slack への到着だけで即時通知が
   成功したと判断しないでください。自動化で転送元 Bot ID を確認する場合は、新方式で実際に届く投稿の ID を確認します。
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

## MCP Events delivery

The Discord Gateway bot can also forward metadata via the MCP Events broker:
home-server → Discord MCP Worker → OpenAI. The Worker stores subscriptions and
returns delivery work to home-server. home-server signs and sends the outbound HTTPS
callback, pinning validated public addresses while retaining the hostname for TLS.
Message bodies, embeds, and attachments stay in Discord. The subscribing Dot can
use the existing Discord MCP read tool to fetch the exact message when needed.

Deploy the Worker with `MCP_EVENTS_AGENT_ID` and `MCP_EVENTS_BRIDGE_HOST` in the
deployment configuration, plus a generated 32-byte hex Worker secret
`MCP_EVENTS_RELAY_TOKEN`. Use an agent with an explicit Discord guild allowlist.
An Access-protected broker needs service authorization for home-server. A dedicated
Workers Dev hostname exposes only the token-guarded relay path; `/mcp` stays on
the existing Access-protected host. Do not use the generic relay credential for
the MCP tools or disable authorization.

Copy `mcp_events_relay.py` and `mcp_events_transport.py` alongside the bridge
script. On home-server, set `DISCORD_MCP_EVENTS_URL=https://<broker>/events/bridge`,
`DISCORD_MCP_EVENTS_TOKEN` to the Worker secret, and use explicit
`DISCORD_MCP_EVENTS_GUILD_IDS` and approved exact
`DISCORD_MCP_EVENTS_CALLBACK_HOSTS`. Callback hostname approval, the public DNS
check, the signed challenge and the existing Bot permission checks all apply.

Rescan the plugin tools and events, then have the Dot subscribe to
`discord.message.created` for the intended Discord guild(s). Include a
`channel_id` for a test scoped to one channel or its threads. For testing, use
`DISCORD_MCP_EVENTS_MODE=observe` and make the new event task verify receipt
without replying. After confirming the full Dot wake, enable appropriate
responses and set the verified guilds to `replace`. Preserve the Slack
configuration for rollback. The bridge uses Slack when there is no active
MCP delivery or the callback rejects before a possible delivery. When a
callback's acknowledgement is uncertain it does not send the same message
to both paths. Set mode to `off` and restart to restore Slack-only delivery.

Restarting still does not replay missed Discord messages. Use one active
responding subscription per guild. Ensure the Dot task uses the Discord
message ID to deduplicate and ignores messages generated by the same Bot.

## ポーリング用受信箱（任意・別プロセス）

`discord_inbox_relay.py` は受信箱を使う Bot 専用の Gateway プロセスです。既存の Slack / MCP Events プロセスの起動コマンドや環境変数は変えません。Python 3.11 以上と既存の `requirements.txt` を使います。

次を専用プロセスの環境変数として設定し、このディレクトリで `python discord_inbox_relay.py` を起動します。秘密は権限を制限した環境ファイルなどで管理してください。

| 変数 | 値 |
| --- | --- |
| `DISCORD_BOT_TOKEN` | 対象アカウント専用の Bot トークン |
| `DISCORD_MCP_INBOX_URL` | Worker の HTTPS URL（パスは `/events/inbox`） |
| `DISCORD_MCP_INBOX_TOKEN` | 対象アカウントに紐づけた受信箱専用の32バイトの乱数（小文字64桁の16進数） |
| `DISCORD_MCP_INBOX_GUILD_IDS` | 許可するサーバー ID のカンマ区切り |
| `DISCORD_MCP_INBOX_ACCESS_ID`, `DISCORD_MCP_INBOX_ACCESS_SECRET` | Access Service Auth を使う場合のみ、両方を設定 |

受信箱への送信データはサーバー・チャンネル・投稿 ID、投稿時刻、対象 Bot へのメンション有無です。本文・添付は送信しません。Bot にチャンネルの閲覧権限を付けてください。返信元が Gateway に含まれない場合は、Bot の権限で返信元1件を照会するため、該当チャンネルの履歴閲覧権限も必要です。確認できない返信にはメンション印が付きません。メッセージ本文の特権インテントは使いません。

送信時のタイムアウト・通信エラー・HTTP 429／5xx は最大3回まで試行します。秒指定の `Retry-After` で待つのは最大2秒です。停止中の投稿、キュー満杯で取り込めなかった投稿、3回の試行で送信できなかった投稿は自動補完しません。権限変更後、受信済みメタデータが受信箱の保持期間まで残る場合があります。本文や添付は、その時点の Bot 権限で通常の MCP ツールから取得してください。

Worker では、対象の `AGENTS_JSON` エントリに OAuth メール、Bot トークン参照、空でない `allowedGuildIds` を設定します。Worker シークレット `MCP_INBOX_RELAY_TOKENS` に内部 agent ID をキー、受信箱専用 Bearer を値とする JSON オブジェクトを登録します。各値は別々に `openssl rand -hex 32` などで生成します。既存の Discord Bot トークンや MCP Events リレーの Bearer は使いません。`/events/inbox` は `MCP_HOST` と同じホストにあり、OAuth の代わりに専用 Bearer を検証します。Access を前段に使う場合は、このパスに常駐リレー用の Service Auth を設定し、`/mcp` の OAuth 保護を維持します。

対象アカウントが OAuth で接続すると、`list_inbox_messages` を利用できます。引数なしは直近5分、`after` と `before` はタイムゾーン付きで終了時刻を含みません。通常は投稿時刻順、`mentions_only: true` でメンションだけを取得します。1ページは最大100件です。

- `next_cursor` が返ったら、次の呼び出しは `{"cursor":"…"}` だけを渡して同じ検索を読み切ります。結果はその検索開始時点の登録範囲に固定されます。
- `before` を明示した過去検索では、最終ページにも `position` は返りません。通常のポーリングでは最終ページの `position` を保存し、次回は `{"position":"…"}` だけを渡します。前回以降に受信箱へ登録された投稿を登録順で受け取れます。遅れて届いた投稿も、投稿から7日以内の登録なら対象です。最終ページを処理してから新しい `position` を保存してください。重複処理を防ぐには `message_id` を使います。
- 受信箱には本文・添付を保存せず、メタデータは投稿から7日で削除します。ギルドの許可を外すと一覧から外れます。チャンネル権限は一覧取得時に再確認しません。Bearer をローテーションした場合、以前のカーソルと保存位置は失効します。
