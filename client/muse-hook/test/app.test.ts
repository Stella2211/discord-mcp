import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { HISTORY_LIMIT } from "../src/state";

const MESSAGE_ID = "100000000000000005";
const CHANNEL_ID = "100000000000000002";
const GUILD_ID = "100000000000000001";
const FIXED_NOW = new Date("2026-12-14T10:00:00.000Z");

function setup(remote: { address: string | undefined }) {
  const dir = mkdtempSync(join(tmpdir(), "wake-api-test-"));
  const statePath = join(dir, "wake-state.json");
  const app = createApp({
    statePath,
    now: () => FIXED_NOW,
    remoteAddress: () => remote.address,
  });
  return { app, statePath };
}

function post(app: ReturnType<typeof createApp>, payload: unknown) {
  return app.request("/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

describe("wake-api", () => {
  test("初期状態の GET /latest は全フィールド null を返す", async () => {
    const { app } = setup({ address: "127.0.0.1" });
    const res = await app.request("/latest");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      message_id: null,
      channel_id: null,
      guild_id: null,
      detected_at: null,
    });
  });

  test("localhost 以外からの POST /notify は 403 で拒否し、状態を変えない", async () => {
    const { app } = setup({ address: "192.0.2.1" });
    const res = await post(app, { message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    expect(res.status).toBe(403);
    const latest = (await (await app.request("/latest")).json()) as { message_id: string | null };
    expect(latest.message_id).toBeNull();
  });

  test("接続元が取れない場合の POST /notify も拒否する", async () => {
    const { app } = setup({ address: undefined });
    const res = await post(app, { message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    expect(res.status).toBe(403);
  });

  test("localhost からの POST が GET /latest に反映され、ID 類以外のキーを含まない", async () => {
    const { app, statePath } = setup({ address: "127.0.0.1" });
    const res = await post(app, { message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    expect(res.status).toBe(200);

    const latestRes = await app.request("/latest");
    const latest = (await latestRes.json()) as Record<string, unknown>;
    expect(Object.keys(latest).sort()).toEqual(["channel_id", "detected_at", "guild_id", "message_id"]);
    expect(latest).toEqual({
      message_id: MESSAGE_ID,
      channel_id: CHANNEL_ID,
      guild_id: GUILD_ID,
      detected_at: FIXED_NOW.toISOString(),
    });

    // 状態ファイルにも本文・著者名に相当するキーが無いことを確かめる。
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual([latest]);
  });

  test("状態は再起動（アプリ作り直し）をまたいで保持される", async () => {
    const remote = { address: "127.0.0.1" };
    const first = setup(remote);
    await post(first.app, { message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    const second = createApp({ statePath: first.statePath, remoteAddress: () => remote.address });
    const latest = (await (await second.request("/latest")).json()) as Record<string, unknown>;
    expect(latest.message_id).toBe(MESSAGE_ID);
  });

  test("不正な POST ボディは 400", async () => {
    const { app } = setup({ address: "::1" });
    expect((await post(app, { message_id: "abc", channel_id: CHANNEL_ID, guild_id: GUILD_ID })).status).toBe(400);
    expect((await post(app, { channel_id: CHANNEL_ID, guild_id: GUILD_ID })).status).toBe(400);
    expect((await post(app, { message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID, content: "本文" })).status).toBe(200);
    // content のような余分なフィールドは保存されない。
    const latest = (await (await app.request("/latest")).json()) as Record<string, unknown>;
    expect("content" in latest).toBe(false);
  });
});

describe("GET /pending", () => {
  test("旧形式から引き継ぎ、再送で順序を変えず、再起動後も未処理分を再取得できる", async () => {
    const { app, statePath } = setup({ address: "127.0.0.1" });
    const baseline = { message_id: "10", channel_id: "20", guild_id: "30" };
    writeFileSync(statePath, JSON.stringify({ ...baseline, detected_at: FIXED_NOW.toISOString() }));
    const first = { ...baseline, message_id: "12" };
    const second = { message_id: "11", channel_id: "21", guild_id: "31" };
    await post(app, first);
    await post(app, second);
    await post(app, first);
    const restarted = createApp({ statePath });
    const read = async (after: string) => (await restarted.request(`/pending?after=${after}`)).json();
    expect(await read("")).toEqual({ items: [baseline, first, second] });
    expect(await read("10")).toEqual({ items: [first, second] });
    expect(await read("10")).toEqual({ items: [first, second] });
    expect(await read("11")).toEqual({ items: [] });
    expect(await (await restarted.request("/latest")).json()).toEqual({
      ...second, detected_at: FIXED_NOW.toISOString(),
    });
  });

  test("上限を超えたら古い順に落とし、範囲外のカーソルには残った全件を返す", async () => {
    const { app, statePath } = setup({ address: "127.0.0.1" });
    const items = Array.from({ length: HISTORY_LIMIT + 2 }, (_, i) => ({
      message_id: String(i + 1), channel_id: CHANNEL_ID, guild_id: GUILD_ID,
    }));
    for (const item of items) await post(app, item);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toHaveLength(HISTORY_LIMIT);
    expect(await (await app.request("/pending?after=1")).json()).toEqual({ items: items.slice(2) });
  });
});

// remoteAddress を差し替えず、実際のアダプタ（@hono/bun の getConnInfo）を通す。
// env は Bun.serve の fetch の第2引数（server）の代わり
describe("POST /notify の接続元の判定（実際のアダプタ）", () => {
  function notify(env?: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "wake-api-adapter-"));
    const app = createApp({ statePath: join(dir, "wake-state.json") });
    const body = JSON.stringify({ message_id: MESSAGE_ID, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
    return app.request("/notify", { method: "POST", headers: { "Content-Type": "application/json" }, body }, env as never);
  }
  const serverWith = (address: string) => ({ requestIP: () => ({ address, family: "IPv4", port: 50000 }) });

  test("ローカルからは受け付ける", async () => {
    expect((await notify(serverWith("127.0.0.1"))).status).toBe(200);
  });

  test("ローカル以外からは 403", async () => {
    expect((await notify(serverWith("192.0.2.1"))).status).toBe(403);
  });

  test("接続元の IP が取れないときは 403", async () => {
    expect((await notify({ requestIP: () => null })).status).toBe(403);
    expect((await notify()).status).toBe(403);
  });
});
