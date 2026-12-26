#!/usr/bin/env bun
// なゆた用 Wake API サーバー。Discord の通知対象メッセージの ID だけを保持し、
// Muse Hook のポーリングから読めるようにする小さなサーバー。
//   WAKE_API_HOST=127.0.0.1 bun src/main.ts
// 環境変数:
//   WAKE_API_HOST       待ち受けホスト（必須。運用ではサーバーの Tailscale IP）
//   WAKE_API_PORT       待ち受けポート（既定 8787）
//   WAKE_API_STATE_PATH 状態ファイルのパス（既定はこのパッケージ直下の wake-state.json）
//
// WAKE_API_HOST が特定 IP の場合、Bun.serve は単一ホストにしかバインド
// できないため、127.0.0.1 と WAKE_API_HOST の両方に待ち受ける（詳細は server.ts）。
import { join } from "node:path";
import { startWakeApi } from "./server";

const host = process.env.WAKE_API_HOST?.trim();
if (!host) {
  console.error("wake-api: WAKE_API_HOST が未設定です");
  process.exit(1);
}
const port = Number(process.env.WAKE_API_PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`wake-api: invalid WAKE_API_PORT: ${process.env.WAKE_API_PORT}`);
  process.exit(1);
}
const statePath = process.env.WAKE_API_STATE_PATH ?? join(import.meta.dir, "..", "wake-state.json");

let servers: ReturnType<typeof startWakeApi>;
try {
  servers = startWakeApi({ host, port, statePath });
} catch (e) {
  console.error(`wake-api: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
for (const server of servers) {
  console.log(`wake-api: listening on http://${server.hostname}:${server.port} (state: ${statePath})`);
}
