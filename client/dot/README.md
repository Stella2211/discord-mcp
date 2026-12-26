# discord-mcp-events-bridge

Discord Gateway で受け取ったサーバー内の新規投稿・返信を、MCP Events の
`discord.message.created` として Dot に通知する Linux 常駐 Bot です。
通知するのはサーバー・チャンネル・投稿・投稿者の ID、投稿元の種別、投稿日時と、
スレッドの場合は親チャンネル ID です。本文・名前・埋め込み・添付は転送しません。
本文が必要な場合は Dot が既存の Discord MCP 読み取りツールで対象の投稿を取得します。

## 前提

- Python 3.10 以上、uv、systemd のユーザーセッションを使います。
- Discord Bot が許可済みのサーバーで対象チャンネルを閲覧できることを確認します。
  ブリッジは Message Content Intent を要求せず、Discord への投稿や履歴の取得もしません。
- MCP Events ブローカーには、サーバーを明示的に限定したエージェント
  (`MCP_EVENTS_AGENT_ID`)、専用ホスト (`MCP_EVENTS_BRIDGE_HOST`)、
  リレー用の認証情報 (`MCP_EVENTS_RELAY_TOKEN`) が必要です。
  リレーの認証情報は `/mcp` の認証には使いません。
- ブローカーは購読を管理し、ブリッジが署名付きの検証リクエストとイベントを
  承認済みの HTTPS コールバックに送ります。公開 IP のみを使い、リダイレクトは追いません。

## インストール

このリポジトリを `~/Programs/discord-mcp` にクローンしておきます。
systemd はクローン内の `client/dot/discord_mcp_events_bridge.py` を直接実行します。
Python の仮想環境は Git の管理外に置きます。別の場所にクローンした場合は、
ユーザー用に配置した unit の `ExecStart` のスクリプトパスを実際の場所に合わせてください。

```bash
cd ~/Programs/discord-mcp
umask 077
app="$HOME/.local/share/discord-mcp-events-bridge"
conf="$HOME/.config/dot"
unit="$HOME/.config/systemd/user"
mkdir -p "$app" "$conf" "$unit"
uv venv "$app/.venv"
uv pip install --python "$app/.venv/bin/python" -r client/dot/requirements.txt
[ -e "$conf/discord-mcp-events-bridge.env" ] || \
  install -m 600 client/dot/discord-mcp-events-bridge.env.example "$conf/discord-mcp-events-bridge.env"
chmod 600 "$conf/discord-mcp-events-bridge.env"
install -m 644 client/dot/discord-mcp-events-bridge.service "$unit/"
```

## 設定

`~/.config/dot/discord-mcp-events-bridge.env` に `KEY=VALUE` 形式で設定します。
複数の ID やホスト名はカンマで区切ります。認証情報は共有・コミットしないでください。

| キー | 内容 |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Discord Bot のトークン |
| `DISCORD_MCP_EVENTS_URL` | `https://<broker>/events/bridge` |
| `DISCORD_MCP_EVENTS_TOKEN` | ブローカーと共有するリレー用トークン（32 バイト、小文字の 16 進数で 64 桁） |
| `DISCORD_MCP_EVENTS_GUILD_IDS` | **必須**。既に許可されたサーバー ID のみ。空欄では起動しない |
| `DISCORD_MCP_EVENTS_CALLBACK_HOSTS` | **必須**。承認済みコールバックの完全なホスト名。ワイルドカード不可 |
| `DISCORD_MCP_EVENTS_CHANNEL_IDS` | 任意。チャンネル・スレッド ID。親を指定すると配下のスレッドも対象。空欄なら許可サーバー内で閲覧可能なすべて |
| `DISCORD_MCP_EVENTS_IGNORE_AUTHOR_IDS` | 任意。除外する投稿者 ID。自分の Bot は常に除外 |
| `DISCORD_MCP_EVENTS_INCLUDE_BOTS` | 既定は `true`。`false` なら他の Bot と Webhook の投稿を除外 |
| `DISCORD_MCP_EVENTS_ACCESS_ID`、`DISCORD_MCP_EVENTS_ACCESS_SECRET` | ブローカーが Cloudflare Access で保護されている場合のみ両方を設定 |

旧設定が残っている場合は、起動時に値を出さず設定名だけを警告します。
`DISCORD_SLACK_CHANNEL_IDS`、`DISCORD_SLACK_IGNORE_AUTHOR_IDS`、`DISCORD_SLACK_INCLUDE_BOTS`
は、対応する新しいキーが未設定の場合に限り同じフィルターとして使います。
新しいキーが空欄でもそちらを優先するため、移行時は既存の制限を引き継いでください。
`DISCORD_MCP_EVENTS_MODE`、旧 Slack の認証・転送先・サーバー設定は無視します。
旧設定から通知対象サーバーを追加することはありません。

## 購読と配信

設定後は `systemctl --user daemon-reload` と
`systemctl --user enable --now discord-mcp-events-bridge.service` で起動します。
旧サービスと同時に稼働させないでください。Dot でツールとイベントを再スキャンし、
許可したサーバーの `discord.message.created` を購読します。対象を絞るには
`channel_id` を指定します。DM、システム投稿、自分の Bot の投稿は対象外です。

送信時に同じサーバーの未送信投稿が 10 件未満なら、従来どおり 1 件ずつ通知します。
10 件以上なら、購読範囲内で投稿 ID が最大の 1 件を通知します。ほかに対象の投稿が
ある場合だけ、イベントの `data.backlog` に次の情報を添えます。

- `omitted_count`: 最新の 1 件を除いた投稿数。
- `channels`: 省略したチャンネル・スレッドごとの `channel_id`、省略数 `count`、
  省略した最古の投稿 ID `oldest_message_id`。購読範囲外の ID や件数は含めません。

キューは全サーバー合計で配信中・再試行待ちを含めて最大 100 件です。満杯なら新着を
破棄します。まとめた通知を配信できなかった場合は投稿をキューに残し、5 秒後に
同じサーバーの新着と合わせて再試行します。一部の購読先だけが失敗した場合は、
その購読先だけに元の対象分を再試行し、新着はその後に処理します。
待機中も別サーバーの通知は処理します。
キューはメモリ上だけにあり、再起動すると失われます。

配信はベストエフォートです。キュー満杯、購読なし、配信失敗・結果不明の場合は
ログに対象の ID だけを記録し、別経路には転送しません。一時的なコールバック障害では
同じイベント ID で最大 3 回試行します。処理中・直近の配信済み・結果不明の投稿は
プロセス内で重複排除します。再起動中の投稿や過去ログは取り込みません。
Dot 側でも投稿 ID で重複を除外してください。

## 更新

Python ファイルだけの更新なら、クローンを更新してサービスを再起動します。コピーは不要です。

```bash
cd ~/Programs/discord-mcp
git pull --ff-only
systemctl --user restart discord-mcp-events-bridge.service
```

依存関係や unit も変わった場合は、`git pull` の後、再起動の前に次の節の該当する手順を実行します。

## 旧コピー方式からの移行・依存関係や unit の更新

旧コピー方式からの移行時は、更新済みのクローンで以下を一度だけ実行します。
既存の `~/.config/dot/discord-mcp-events-bridge.env` と仮想環境はそのまま使います。
移行後の更新では、変更のあった項目だけを反映してから再起動します。

```bash
cd ~/Programs/discord-mcp
# requirements.txt の変更を反映
uv pip install --python "$HOME/.local/share/discord-mcp-events-bridge/.venv/bin/python" \
  -r client/dot/requirements.txt
# unit の変更を反映（クローン先が異なる場合は daemon-reload の前に ExecStart を調整）
install -m 644 client/dot/discord-mcp-events-bridge.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user restart discord-mcp-events-bridge.service
```

移行後は `~/.local/share/discord-mcp-events-bridge/` にコピーした旧スクリプトと
`requirements.txt` は使いません。同じ場所の `.venv` は引き続き必要です。

## ローカルテスト

外部 API や実際の認証情報は使いません。

```bash
uv run --no-project --with-requirements client/dot/requirements.txt python -B -m unittest discover -s client/dot
```

ポーリング型の受信箱については [client/inbox](../inbox/README.md) を参照してください。
