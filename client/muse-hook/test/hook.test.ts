import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";

// 実際の Hook の保存先だけをテスト用に差し替える。curl とランタイムはすべてモック。
const hook = readFileSync(join(import.meta.dir, "../muse-wake-hook.sh"), "utf8")
  .replace(/^STATE_FILE=.*$/m, 'STATE_FILE="$PWD/cursor"');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wake-hook-"));
  dirs.push(dir);
  const app = createApp({ statePath: join(dir, "history"), remoteAddress: () => "127.0.0.1" });
  const runtime = join(dir, "runtime.sh");
  writeFileSync(runtime, `
    curl() {
      printf '%s' "\${!#}" > url
      printf '%s' "$RESPONSE"
    }
    log() { :; }
    silent() { echo silent; exit 0; }
    wake() { echo "$2"; exit "$WAKE_STATUS"; }
  `);
  async function post(message_id: string, channel_id: string) {
    const item = { message_id, channel_id, guild_id: "30" };
    const res = await app.request("/notify", { method: "POST", body: JSON.stringify(item) });
    expect(res.status).toBe(200);
    return item;
  }
  async function poll(after: string, { busy = false, dryRun = false, offline = false } = {}) {
    const path = `/pending?after=${after}`;
    const result = Bun.spawnSync(["bash", "-c", hook], {
      cwd: dir,
      env: {
        PATH: "/usr/bin:/bin",
        HATCH_HOOK_RUNTIME: runtime,
        HTTPS_PROXY: "http://proxy.invalid:8080",
        HATCH_HOOK_DRY_RUN: dryRun ? "1" : "0",
        RESPONSE: offline ? "" : await (await app.request(path)).text(),
        WAKE_STATUS: busy ? "1" : "0",
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(busy ? 1 : 0);
    expect(readFileSync(join(dir, "url"), "utf8")).toEndWith(path);
    const output = result.stdout.toString().trim();
    return output === "silent" ? output : JSON.parse(output);
  }
  return { post, poll };
}

test("初回の履歴は通知せず、失敗分と後続をまとめて1回で起こし、成功後だけ進める", async () => {
  const { post, poll } = setup();
  await post("10", "20");
  expect(await poll("")).toBe("silent");
  const first = await post("11", "20");
  expect(await poll("10", { busy: true })).toEqual({ message_id: "11", channel_id: "20" });
  const second = await post("12", "21");
  const batch = { message_id: "12", channel_id: "21", items: [first, second] };
  expect(await poll("10", { offline: true })).toBe("silent");
  expect(await poll("10", { dryRun: true })).toEqual(batch);
  expect(await poll("10")).toEqual(batch);
  expect(await poll("12")).toBe("silent");
});

test("初回の履歴が空でも次の1件を通知する", async () => {
  const { post, poll } = setup();
  expect(await poll("")).toBe("silent");
  await post("11", "20");
  expect(await poll("")).toEqual({ message_id: "11", channel_id: "20" });
  expect(await poll("11")).toBe("silent");
});
