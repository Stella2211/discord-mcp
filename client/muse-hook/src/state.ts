import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// 受信順に保持する。本文・著者名・トークンは保存も返却もしない。
export const HISTORY_LIMIT = 32;

export interface WakeState {
  message_id: string;
  channel_id: string;
  guild_id: string;
  detected_at: string;
}

export function loadHistory(statePath: string): WakeState[] {
  if (!existsSync(statePath)) return [];
  // 読み込み自体が失敗した場合は空の履歴で上書きせず、POST を失敗させる。
  const contents = readFileSync(statePath, "utf8");
  try {
    const raw = JSON.parse(contents);
    // 旧形式（最新の1件だけ）も履歴の先頭として引き継ぐ。
    const entries = Array.isArray(raw) ? raw.slice(-HISTORY_LIMIT) : [raw];
    const history: WakeState[] = [];
    for (const entry of entries) {
      const { message_id, channel_id, guild_id, detected_at } = entry ?? {};
      if (
        typeof message_id === "string" &&
        typeof channel_id === "string" &&
        typeof guild_id === "string" &&
        typeof detected_at === "string"
      ) {
        history.push({ message_id, channel_id, guild_id, detected_at });
      }
    }
    return history;
  } catch {
    // 壊れた状態ファイルは「未登録」として扱い、次の POST で上書きさせる。
    return [];
  }
}

// 同一プロセス内で読み出しから rename まで同期処理とし、連続する POST を取りこぼさない。
export function appendState(statePath: string, state: WakeState): void {
  const history = loadHistory(statePath);
  if (history.some((item) => item.message_id === state.message_id)) return;
  history.push(state);
  if (history.length > HISTORY_LIMIT) history.shift();

  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(history, null, 2)}\n`, "utf8");
  renameSync(tmp, statePath);
}
