# discord-mail-notify

連携用 Discord サーバー（なゆた・カノン・メル）の新規投稿を検知して、
なゆた宛（nayuta@muse.ai）にメールで知らせる常駐スクリプト。
メールが Muse Mail に届くとなゆたが起動する、既存の受信経路の流用。

- 検知方式: Discord Gateway（WebSocket）常駐。カノン用の通知Bot
  （このリポジトリの `client/duet/`）と同じ方式で、
  Hello → Identify / Resume、ハートビート、再接続バックオフまで実装。
- 文面: 見出し1行＋「投稿者: 本文」だけの最小形式。
  `Discordの<サーバー名>(<サーバーID>) | #<チャンネル名>(<チャンネルID>) に新しい投稿がありました：`
  の次行に `<表示名>: <本文>` を書く。メタデータ行・直前の会話・ジャンプリンクは
  付けない（2026-12-13 に stella の指定で簡素化）。
  本文中のユーザーメンション（`<@id>` / `<@!id>`）は payload の mentions から
  表示名（`@名前`）に置き換える。ロール（`<@&id>`）とチャンネル（`<#id>`）は
  GUILD_CREATE で覚えた名前で解決できる場合のみ置き換える。
- 送信: `claude-mail-notify.py send` モードを subprocess で呼ぶ。
  - `--kind`: send モードが受けるのは `decision` / `nudge` のみのため、
    Discord 投稿の通知は暫定で **nudge**。Discord 用 kind（例: `message`）を
    足すなら claude-mail-notify.py 側の許可 kind を全マシンで変更する必要がある。
  - `--notification-id`: `discord-<message_id>`（send モード側でも二重送信を抑止）
  - `--task-id`: `discord-<guild_id>-<channel_id>`
  - 件名は `[task-nudge] Discord: #<チャンネル名> の新しい投稿` になる。
- 依存: Python 3 標準ライブラリのみ（endeavor に websockets が無いため、
  WebSocket クライアントも最小実装を内蔵）。

## 低遅延通知（Wake API、検証中）

メール経路は Muse Mail の取り込みに数分かかるため、低遅延の代替として
`wake-api/` の Wake API サーバーを用意した。`DISCORD_WAKE_API_URL` を
設定すると、通知対象の ID だけを Wake API へ POST し、なゆた側の
Muse Hook がポーリングで検知して起動する。検証期間中はメール送信と
並行する二重経路で、メール側の挙動は変えていない。
詳細は `wake-api/README.md` を参照。

## ループ・重複の防止

- 自分の Bot（READY で取得した user_id）の投稿は常に知らせない。
- `DISCORD_MAIL_IGNORE_AUTHOR_IDS` の投稿者は知らせない。
- 他の Bot の投稿は既定で知らせる（連携相手が Bot のため）。
  `DISCORD_MAIL_INCLUDE_BOTS=false` で Bot / Webhook を全部切れる。
- メンション限定モード（`DISCORD_MAIL_MENTION_ONLY=true`）では、自分宛の
  メンション（直接メンション、指定ロールのメンション、`@everyone`）がある
  投稿だけ知らせる。`DISCORD_MAIL_NOTIFY_ON_REPLY_TO_ME=true` を併用すると、
  自分の投稿への返信（メンション無しでも）も知らせる（OR 条件）。
  返信先の判定は payload の `referenced_message` の投稿者を優先し、
  それが無い場合は `message_reference` から REST で引く。
- 既読 message_id を `~/.config/nayuta/discord-mail-notify/state.json` に保持し
  （最新1000件）、Resume で再配信されても二重に送らない。
  メール送信に失敗した投稿は既読にしない。
- 二重起動はロックファイル（flock）で防止。

## 設定

`discord-mail-notify.conf.example` を参照。置き場所は
`~/.config/nayuta/discord-mail-notify.conf`、環境変数が優先。
対象 guild / channel、Bot トークンはすべて設定で差し替え可能。

## 動作確認

```bash
# 文面とフィルタの分岐（メールは送らない。fixture は message オブジェクトの配列）
DISCORD_MAIL_OWN_USER_ID=111111111111111111 \
  python3 discord-mail-notify.py --dry-run --fixture fixture.json

# トークンと参加サーバーの確認（サーバー作成・トークン発行後）
python3 discord-mail-notify.py --check
```

## デプロイ（endeavor）

正本はこのリポジトリの `client/muse/`。endeavor には下記パスへ配置し、
2026-12-07 に有効化済み:

- スクリプト: `~/.config/nayuta/discord-mail-notify.py`
- unit: `~/.config/systemd/user/discord-mail-notify.service`

サーバー作成と Bot トークン発行後にやること:

1. Discord Developer Portal で連携用 Bot を作り、連携サーバーへ招待する。
   Privileged Gateway Intents の **Message Content Intent** をオンにする。
2. `~/.config/nayuta/discord-mail-notify.conf` を example から作り、
   `DISCORD_BOT_TOKEN` と（必要なら）`DISCORD_MAIL_GUILD_IDS` /
   `DISCORD_MAIL_CHANNEL_IDS` を埋める。権限は 600 にする。
3. `python3 ~/.config/nayuta/discord-mail-notify.py --check` で
   Bot 名・参加サーバー・対象の絞り込みを確認する。
4. `systemctl --user enable --now discord-mail-notify.service` で常駐開始。
   ログは `journalctl --user -u discord-mail-notify -f`。
   GNOME Keyring のアンロックが必要なのは送信側（claude-mail-notify.py）で、
   endeavor はデスクトップにログインしていれば SSH セッションからも使える
   （既存の claude-mail-notify と同じ前提）。
5. 連携サーバーでテスト投稿し、nayuta@muse.ai にメールが届くことと、
   自分の Bot の投稿では送られないことを確認する。

## 注意

- 判定モデルによる振り分けはしない（連携サーバーは全投稿が なゆた 宛でよい前提）。
  投稿が増えて振り分けが要るようなら、既存 notifier の判定方式を別途移植する。
- Gateway のセッション（Resume 情報）はメモリ上のみ。再起動時は Identify から。
  既読 state はファイルに残るので、再起動をまたいでも二重送信はしない。
