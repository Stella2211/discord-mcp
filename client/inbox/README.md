# discord-inbox-relay

ポーリング型エージェント共用の受信箱リレー。特定のエージェント専用ではありません。

## ポーリング用受信箱（任意・別プロセス）

`discord_inbox_relay.py` は受信箱を使う Bot 専用の Gateway プロセスです。既存の Slack / MCP Events プロセスの起動コマンドや環境変数は変えません。Python 3.11 以上を使います。依存はこのディレクトリの `requirements.txt` を使います。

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

ローカルテスト（外部 API・トークン不要）:

```bash
python3 -m unittest discover -s client/inbox
```
