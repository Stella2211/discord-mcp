#!/usr/bin/env bun
// なゆた用 Wake API サーバー。Discord の通知対象メッセージの ID だけを保持し、
// Muse Hook のポーリングから読めるようにする小さなサーバー。
//   bun src/main.ts
// 環境変数:
//   WAKE_API_HOST       待ち受けホスト（既定 127.0.0.1。運用では endeavor の Tailscale IP）
//   WAKE_API_PORT       待ち受けポート（既定 8787）
//   WAKE_API_STATE_PATH 状態ファイルのパス（既定はこのパッケージ直下の wake-state.json）
import { join } from "node:path";
import { createApp } from "./app";

const host = process.env.WAKE_API_HOST ?? "127.0.0.1";
const port = Number(process.env.WAKE_API_PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`wake-api: invalid WAKE_API_PORT: ${process.env.WAKE_API_PORT}`);
  process.exit(1);
}
const statePath = process.env.WAKE_API_STATE_PATH ?? join(import.meta.dir, "..", "wake-state.json");

const app = createApp({ statePath });
const server = Bun.serve({ hostname: host, port, fetch: app.fetch });
console.log(`wake-api: listening on http://${host}:${server.port} (state: ${statePath})`);
