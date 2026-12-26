# muse-hook（Wake API + POST スクリプト + Muse Hook）

なゆた用 Discord 通知の低遅延経路。現行のメール通知
（`client/muse-mail/discord-mail-notify.py`）は Muse Mail の取り込みに
数分（実測 2〜8 分）かかるため、それに代わる経路として用意した。
メール経路とは独立した構成で、検証が終わるまでは両方を並行稼働できる。

構成（Wake API と POST スクリプトは同じサーバー上、Hook は なゆた 側）:

1. **Wake API サーバー**（`src/`、Hono + Bun）:
   通知対象メッセージの ID だけを保持する小さなサーバー。
   - `GET /latest`: 最新の通知対象について `message_id` / `channel_id` /
     `guild_id` / `detected_at` のみ返す。未登録時は全フィールド `null`。
     投稿本文・著者名・トークンは保存も返却もしない（POST で余分な
     フィールドが来ても捨てる）。
   - `GET /pending?after=<message_id>`: 指定した ID より後に受け付けた
     `{message_id, channel_id, guild_id}` を受信順に `{"items":[...]}` で返す。
     新着がなければ `{"items":[]}`。取得しても履歴は消えない。
   - `POST /notify`: `{message_id, channel_id, guild_id}` を受けて状態
     ファイル（JSON）へ一時ファイル + rename でアトミックに永続化する。
     接続元が localhost の場合のみ許可し、それ以外は 403。
   - `WAKE_API_HOST` は必須。未設定・空欄の場合は起動しない。
     運用ではサーバーの Tailscale IP を指定し、公開インターネットや LAN には出さない。
     ローカルのみで使う場合は `127.0.0.1` を明示する。
     ポート（`WAKE_API_PORT`、既定 `8787`）と状態ファイルのパス
     （`WAKE_API_STATE_PATH`）も環境変数で変更できる。
     Tailscale の ACL では GET を叩く なゆた の VM と管理用ホストだけに絞る。
   - Bun.serve は単一ホストにしかバインドできないため、`WAKE_API_HOST` が
     特定 IP の場合は `127.0.0.1` にも同時に待ち受ける（同じ状態を
     共有）。これにより同一ホスト上の POST スクリプトは `127.0.0.1` へ
     接続でき、**サーバーの unit は1つで済む**（ホストごとに unit を分ける
     回避策は不要）。POST の localhost 判定は接続元で行うため、Tailscale 側の
     待ち受けから書き込むことはできない。
2. **POST スクリプト**（`discord-wake-notify.py`、Python 標準ライブラリのみ）:
   Discord Gateway に常駐し、現行メール通知と同じ条件で通知対象の投稿を
   検知したら、メールを送らずに Wake API の `POST /notify` へ ID だけを送る。
   通知対象の条件（メール通知側の現行運用と同じ）:
   - 対象サーバーに一致（運用では星図郵便局を `DISCORD_WAKE_GUILD_IDS` に指定）
   - 自分の Bot の投稿は常に対象外
   - メンション限定（既定 on）: 自分宛の直接メンション、
     エージェント用ロールのメンション、`@everyone`
   - 自分の投稿への返信も対象（既定 on、メンションとの OR 条件）
   - 既読 message_id を状態ファイルに保持し、再配信でも二重に送らない
3. **Muse Hook**（`muse-wake-hook.sh`、雛形）:
   なゆた側の hook が Tailscale トンネルプロキシ経由で `GET /pending` を
   ポーリングし、前回の続きから新着をまとめて1回だけ wake する。到達不能時と
   新着が無いときは silent で終わる。スクリプトに秘密情報は置かない。
   起きた なゆた は discord-mcp で本文を読んで対応する。

## 保持件数と再試行

- Wake API は直近 **32件** を保存する。保持中の同じ message_id の再送は
  重複登録せず、上限を超えると未処理でも最古のものから落とす。`after` が
  未指定または履歴にない場合は保持中の全件を返す。旧形式の状態ファイルは
  1件の履歴として読み込む。
- Hook は初回の取得に成功したら最新 ID（履歴が空なら空文字）を基準として
  記録し、過去分では起こさない。以降の wake には従来どおり最新の
  `message_id` と `channel_id` を渡す。複数件なら最新分も含む全件を
  `items` に添えるので、各項目のチャンネルで確認する。
- Hook は `wake` が成功したときだけ基準を更新する。取得失敗・wake の非ゼロ終了・
  dry-run では更新せず、次回はその間の新着もまとめて再取得する。成功は
  wake の終了状態で判定し、受信側の処理完了までは確認しない。成功直後に記録が
  失敗した場合は重複し得る。
- 送信元は従来どおり POST 成功時だけ既読にする。失敗した投稿は Gateway から
  再配信されれば再試行する。送信元での自動再送は行わない。

## セットアップ（サーバー側）

前提: サーバーにこのリポジトリの共有クローンと Bun があること。

1. Wake API サーバーを配置する。新規・移行時ともに、unit の導入前に
   `~/.config/nayuta/discord-wake-api.conf`（必須の EnvironmentFile）を作成する。
   次の例の `<wake-api-tailscale-ip>` はサーバーの Tailscale IP に置き換える。
   既存の unit に直接指定していた場合は、その値を移す。

   ```ini
   WAKE_API_HOST=<wake-api-tailscale-ip>
   ```

   ```bash
   cd ~/Programs/discord-mcp/client/muse-hook
   bun install
   cp discord-wake-api.service ~/.config/systemd/user/
   # WorkingDirectory と bun のパスを配置先に合わせて直す
   systemctl --user daemon-reload
   systemctl --user enable --now discord-wake-api.service
   ```

   両方の user unit の `%h` は実行ユーザーのホームディレクトリを指す。
   Wake API の unit はこの1つだけ。`WAKE_API_HOST` に Tailscale IP を指定しても
   `127.0.0.1` でも待ち受けるため、localhost 用に別の unit を立てる必要はない。

2. Tailscale の ACL で、サーバーの `8787` 番へアクセスできるのを
   なゆた の VM と管理用ホストだけに絞る。

3. POST スクリプトを配置する。

   ```bash
   install -m 755 discord-wake-notify.py ~/.config/nayuta/
   # discord-wake-notify.conf.example を ~/.config/nayuta/discord-wake-notify.conf
   # にコピーし、トークン・対象サーバー・ロール ID を埋める（権限 600）
   python3 ~/.config/nayuta/discord-wake-notify.py --check
   cp discord-wake-notify.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now discord-wake-notify.service
   ```

   注意: メール通知側と**同じ Bot トークンで両方を常駐させると、Gateway の
   セッションが2つ立つ**。検知自体は重複しても Wake 側は ID の上書き、
   メール側は既読管理でそれぞれ冪等だが、検証期間が終わったら
   下記の手順でメール側を止めること。

4. Hook を登録する（なゆた側）。
   `muse-wake-hook.sh` を `~/hooks/scripts/discord-wake.sh` にコピーし、
   `WAKE_API_HOST` をサーバー側と同じ Tailscale IP に書き換える。
   hook として `poll_interval_secs` 10〜30 で登録し、dry_run で
   silent/wake の判定を確認してから enable する。
   初回ポーリングは基準の記録だけで wake しない。

## 動作確認

サーバー上での確認（`<wake-api-tailscale-ip>` は設定した IP に置き換える）:

```bash
# 未登録なら全て null、登録後は ID 類だけが返る
curl 'http://<wake-api-tailscale-ip>:8787/latest'

# 同一ホストから手動で登録してみる（localhost からの POST だけ通る）
curl -X POST http://127.0.0.1:8787/notify \
  -H 'Content-Type: application/json' \
  -d '{"message_id":"100000000000000005","channel_id":"100000000000000002","guild_id":"100000000000000001"}'
```

POST スクリプトの dry-run（POST せず、フィルタの分岐と送る内容を確認）:

```bash
DISCORD_WAKE_OWN_USER_ID=<自分のBotのuser_id> \
  python3 discord-wake-notify.py --dry-run --fixture fixture.json
```

同梱の `fixture.json` はメール通知側と同じテストデータで、メンション無しは
`no-mention`、自分の投稿は `self`、メンション・ロールメンション・返信に
該当するものだけ `sent`（= POST する）になるのが期待値。

最後に連携サーバーへテスト投稿し、メールより先に（数十秒以内に）
なゆたが起きることを確認する。

## メール通知から切り替える手順

Wake 経路の正常動作が確認できたら、メール経路を止める。
メール通知側のファイル（`client/muse-mail/`）には手を入れない。

1. サーバー上でメール通知サービスを止める。

   ```bash
   systemctl --user disable --now discord-mail-notify.service
   ```

2. Wake 側の2サービスが動いていることを確認する。

   ```bash
   systemctl --user status discord-wake-api.service discord-wake-notify.service
   ```

3. 連携サーバーへテスト投稿し、メールが来ないことと、Hook 経由で
   なゆたが起きることを確認する。

戻す場合は `systemctl --user enable --now discord-mail-notify.service` で
メール通知を再開し、Wake 側を止める。なお Wake API やサーバーが
落ちている間は Hook は silent で終わり、メールへの自動フォールバックは
無い点に注意する。
