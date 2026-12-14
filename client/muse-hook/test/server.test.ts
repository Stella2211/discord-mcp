import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenHosts, startWakeApi } from "../src/server";

const MESSAGE_ID = "100000000000000005";
const CHANNEL_ID = "100000000000000002";
const GUILD_ID = "100000000000000001";

describe("listenHosts", () => {
  test("127.0.0.1 の場合はそのホストだけ", () => {
    expect(listenHosts("127.0.0.1")).toEqual(["127.0.0.1"]);
  });

  test("それ以外のホストでは 127.0.0.1 も加わる", () => {
    expect(listenHosts("100.70.37.112")).toEqual(["100.70.37.112", "127.0.0.1"]);
  });

  test("0.0.0.0 はエラーにする", () => {
    expect(() => listenHosts("0.0.0.0")).toThrow("0.0.0.0");
  });
});

describe("startWakeApi の二重待ち受け", () => {
  let servers: ReturnType<typeof startWakeApi> = [];
  afterEach(() => {
    for (const server of servers) server.stop(true);
    servers = [];
  });

  test("127.0.0.1 と ::1 の両方で待ち受け、状態を共有し、localhost 判定が両方で効く", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-api-serve-"));
    const statePath = join(dir, "wake-state.json");
    // ::1 を「127.0.0.1 以外のホスト」の代表として使う（どちらもローカルで束縛できる）。
    const port = 20000 + Math.floor(Math.random() * 20000);
    servers = startWakeApi({ host: "::1", port, statePath });
    expect(servers.length).toBe(2);

    const payload = JSON.stringify({ message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    const headers = { "Content-Type": "application/json" };

    // 127.0.0.1 側への POST（同一ホスト上の通知スクリプト相当）は通る。
    const postLocal = await fetch(`http://127.0.0.1:${port}/notify`, { method: "POST", headers, body: payload });
    expect(postLocal.status).toBe(200);

    // もう一方の待ち受けからも同じ状態が見える（状態ストアの共有）。
    const latestV6 = (await (await fetch(`http://[::1]:${port}/latest`)).json()) as { message_id: string | null };
    expect(latestV6.message_id).toBe(MESSAGE_ID);

    // ::1 側への POST も接続元が localhost なので通る。
    const postV6 = await fetch(`http://[::1]:${port}/notify`, { method: "POST", headers, body: payload });
    expect(postV6.status).toBe(200);
    const latestLocal = (await (await fetch(`http://127.0.0.1:${port}/latest`)).json()) as { message_id: string | null };
    expect(latestLocal.message_id).toBe(MESSAGE_ID);
  });

  test("WAKE_API_HOST=127.0.0.1 の場合は待ち受けは1つだけ", () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-api-serve-"));
    const port = 20000 + Math.floor(Math.random() * 20000);
    servers = startWakeApi({ host: "127.0.0.1", port, statePath: join(dir, "wake-state.json") });
    expect(servers.length).toBe(1);
  });

  test("WAKE_API_HOST=0.0.0.0 の場合は起動がエラーで失敗する", () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-api-serve-"));
    const port = 20000 + Math.floor(Math.random() * 20000);
    expect(() => startWakeApi({ host: "0.0.0.0", port, statePath: join(dir, "wake-state.json") })).toThrow(
      "0.0.0.0",
    );
    expect(servers.length).toBe(0);
  });
});
