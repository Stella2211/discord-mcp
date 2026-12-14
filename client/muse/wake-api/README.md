# discord-wake-api

なゆた用 Discord 通知の低遅延経路。現行のメール通知
（`client/muse/discord-mail-notify.py`）は Muse Mail の取り込みに
数分（実測 2〜8 分）かかるため、それに代わる経路として用意した。

構成:

1. **Wake API サーバー**（このディレクトリ、Hono + Bun）:
   通知対象メッセージの ID だけを保持する小さなサーバー。
2. **通知スクリプトの POST**:
   `discord-mail-notify.py` が通知対象を検知したとき、同じホスト上の
   Wake API へ `POST /notify` する（環境変数で有効化、後述）。
3. **Muse Hook のポーリング**:
   なゆた側の hook が数十秒間隔で `GET /latest` を叩き、
   新しい message_id のときだけ なゆたを起こす（Wake）。
   起きた なゆた は discord-mcp で本文を読んで対応する。

## セキュリティの考え方

- `GET /latest` が返すのは `message_id` / `channel_id` / `guild_id` /
  `detected_at` だけ。投稿本文・著者名・トークン類はサーバーに
  そもそも保存しない（POST で余分なフィールドが来ても捨てる）。
- `POST /notify` は接続元が localhost の場合のみ許可する（403 で拒否）。
  通知スクリプトと同一ホストで動かす前提。
- 待ち受けは Tailscale IP にだけバインドする。公開インターネットや
  LAN には出さない。Tailscale の ACL では、GET を叩く なゆた の VM と
  管理用ホストだけに絞ること。
- Hook のポーリングスクリプトに秘密情報は置かない
  （Tailscale トンネルプロキシ経由の素の GET のみ）。

## エンドポイント

- `GET /latest`
  - 登録あり: `{"message_id": "...", "channel_id": "...", "guild_id": "...", "detected_at": "<ISO 8601>"}`
  - 未登録: 全フィールド `null` の同じ形を返す。
- `POST /notify`
  - Body: `{"message_id": "...", "channel_id": "...", "guild_id": "..."}`
    （いずれも数字だけの文字列＝Discord の Snowflake）
  - localhost 以外からは 403、不正なボディは 400。
  - 状態はファイル（JSON）に一時ファイル + rename でアトミックに書く。

## 環境変数（サーバー）

| 名前 | 既定 | 内容 |
| --- | --- | --- |
| `WAKE_API_HOST` | `127.0.0.1` | 待ち受けホスト。運用では endeavor の Tailscale IP `100.70.37.112` |
| `WAKE_API_PORT` | `8787` | 待ち受けポート |
| `WAKE_API_STATE_PATH` | パッケージ直下の `wake-state.json` | 状態ファイルのパス |

## セットアップ（endeavor）

前提: endeavor にこのリポジトリの共有クローンと Bun があること。

1. サーバーを配置する。

   ```bash
   cd ~/Programs/discord-mcp/client/muse/wake-api
   bun install
   ```

2. systemd user unit を入れる。`discord-wake-api.service` を
   `~/.config/systemd/user/` にコピーし、WorkingDirectory と
   bun のパス、待ち受け IP を配置先に合わせて直してから有効化する。

   ```bash
   cp discord-wake-api.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now discord-wake-api.service
   journalctl --user -u discord-wake-api -f
   ```

3. Tailscale の ACL で、endeavor の `8787` 番へアクセスできるのを
   なゆた の VM と管理用ホストだけに絞る。

4. 通知スクリプト側を有効化する。endeavor の
   `~/.config/nayuta/discord-mail-notify.conf` に1行足す
   （通知スクリプトと同一ホストなので localhost でよい）。

   ```ini
   DISCORD_WAKE_API_URL=http://127.0.0.1:8787
   ```

   その後 `discord-mail-notify.service` を再起動すると、検証期間中は
   メール送信（既存の挙動は無変更）と Wake POST の二重経路になる。
   Wake POST が失敗してもメール送信には影響せず、ログに残るだけ。

5. Hook を登録する（なゆた側）。
   `muse-wake-hook.sh` を `~/hooks/scripts/discord-wake.sh` にコピーし、
   `WAKE_API_HOST` を endeavor の Tailscale IP に書き換える。
   hook として `poll_interval_secs` 10〜30 で登録し、dry_run で
   silent/wake の判定を確認してから enable する。
   初回ポーリングは基準の記録だけで Wake しない。

## 動作確認

```bash
# 未登録なら全て null、登録後は ID 類だけが返る
curl http://100.70.37.112:8787/latest

# 同一ホストから手動で登録してみる（localhost からの POST だけ通る）
curl -X POST http://127.0.0.1:8787/notify \
  -H 'Content-Type: application/json' \
  -d '{"message_id":"100000000000000005","channel_id":"100000000000000002","guild_id":"100000000000000001"}'
```

連携サーバーにテスト投稿し、メールより先に（数十秒以内に）
なゆたが起きることを確認する。メール経路はこの間も予備として動き続ける。

## メール通知を止める手順（案）

Wake 経路の正常動作が確認できたら、メール側だけを止める。
現行の `discord-mail-notify.py` にはメール送信だけを切る設定が無いので、
止める場合は次のどちらかになる（未実装のものを含む案として置く）。

- 案A（本命）: `discord-mail-notify.py` に
  `DISCORD_MAIL_SEND_ENABLED=false` のような送信無効化フラグを足し、
  Gateway 検知と Wake POST は続けたままメール送信だけを止める。
  検証完了後に別 PR で実装する。
- 案B（暫定）: Wake 経路の稼働を前提に `discord-mail-notify.service`
  側の送信先（`CLAUDE_MAIL_NOTIFY_PATH`）を差し替える方法は、
  送信失敗として扱われて既読管理が壊れるため採らない。

メールを止めた後も、Wake API や endeavor が落ちた場合は通知が
届かなくなる点に注意する（hook は到達不能時に silent で終わり、
自動ではメールにフォールバックしない）。
