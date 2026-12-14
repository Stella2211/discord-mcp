import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Wake API が保持する状態は「最新の通知対象メッセージの ID 類」だけ。
// 投稿本文・著者名・トークンは絶対にここへ入れない（GET /latest でそのまま返すため）。
export interface WakeState {
  message_id: string;
  channel_id: string;
  guild_id: string;
  detected_at: string;
}

export function loadState(statePath: string): WakeState | null {
  if (!existsSync(statePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<WakeState>;
    if (
      typeof raw.message_id === "string" &&
      typeof raw.channel_id === "string" &&
      typeof raw.guild_id === "string" &&
      typeof raw.detected_at === "string"
    ) {
      return {
        message_id: raw.message_id,
        channel_id: raw.channel_id,
        guild_id: raw.guild_id,
        detected_at: raw.detected_at,
      };
    }
  } catch {
    // 壊れた状態ファイルは「未登録」として扱い、次の POST で上書きさせる。
  }
  return null;
}

// 書き込みは一時ファイル + rename でアトミックにする（読み手が中途半端な JSON を掴まない）。
export function saveState(statePath: string, state: WakeState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, statePath);
}
