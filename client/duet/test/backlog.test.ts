import { expect, test } from "bun:test";
import { DuetQueue, DuetRouter, MAX_MESSAGE_CHARS, type SendFn } from "../src/duet";
import { messageNotice, SYSTEM_NOTICE } from "../src/format";
import { CHANNEL, FakeClock, GUILD, msg, OTHER, TARGET } from "./support";

function queue(send: SendFn) {
  const clock = new FakeClock();
  return new DuetQueue({ send, minIntervalMs: 30_000, now: clock.now, setTimeout: clock.setTimeout, log: () => {} });
}

const posts = (n: number) => Array.from({ length: n }, () => msg({ content: "本文", member: { nick: "表示名" } }));
const group = (messages: ReturnType<typeof posts>, channel = CHANNEL) => messageNotice("relevant", GUILD, channel, messages);
const link = (channel: string, id: string) => `https://discord.com/channels/${GUILD}/${channel}/${id}`;
const second = "110000000000000002";

test("nine posts keep grouped lines and status order; a single batch of ten is summarized", async () => {
  const sent: string[] = [];
  const q = queue(async (t) => void sent.push(t));
  const first = group(posts(4));
  const next = group(posts(5));
  q.push(first);
  q.push(SYSTEM_NOTICE.modelFailure);
  q.push(next);
  await q.flush();
  expect(sent[0]).toContain("投稿 9 件とお知らせ 1 件");
  expect(sent[0]!.split("\n\n----------\n\n").slice(1)).toEqual([first.text, SYSTEM_NOTICE.modelFailure, next.text]);
  const ten = posts(10);
  q.push(group(ten));
  expect(q.size).toBe(10);
  await q.flush();
  expect(sent[1]).toBe(
    group(ten.slice(-1)).text + "\nほか9件を省略\n" +
    `channel_id: ${CHANNEL} / 9件省略 / 最古: ${link(CHANNEL, ten[0]!.id)}`,
  );
  expect(q.size).toBe(0);
});

test("the latest post stays between the same alerts when the tenth post arrives", async () => {
  const sent: string[] = [];
  const q = queue(async (t) => void sent.push(t));
  const older = posts(9);
  const latest = group(posts(1), second);
  q.push(group(older));
  q.push(SYSTEM_NOTICE.modelFailure);
  q.push(latest);
  q.push(SYSTEM_NOTICE.gatewayStopped);
  await q.flush();
  expect(sent[0]!.split("\n\n----------\n\n")).toEqual([
    "（Discord の投稿 10 件とお知らせ 2 件をまとめて送ります）",
    SYSTEM_NOTICE.modelFailure,
    latest.text + `\nほか9件を省略\nchannel_id: ${CHANNEL} / 9件省略 / 最古: ${link(CHANNEL, older[0]!.id)}`,
    SYSTEM_NOTICE.gatewayStopped,
  ]);
});

test("routes count posts separately; delayed batches cannot replace the newest direct post", async () => {
  const sent = new Map<string | undefined, string>();
  const router = new DuetRouter((route) => queue(async (text) => void sent.set(route, text)));
  const a = posts(6);
  const b = posts(3);
  const latest = msg({ author: { id: TARGET, username: "表示名" } });
  const other = group(posts(9));
  router.push(group(a.slice(2)), "work");
  router.push(other);
  router.push(messageNotice("mention", GUILD, second, [latest]), "work");
  router.push(group(b, second), "work");
  router.push(group(a.slice(0, 2)), "work");
  router.push(SYSTEM_NOTICE.routeFailure);
  await router.flush();
  const work = sent.get("work")!;
  expect(work.match(/message_id: \d+ \/ user_id: \d+/g)).toEqual([`message_id: ${latest.id} / user_id: ${TARGET}`]);
  expect(work).toContain("ほか9件を省略");
  expect(work).toContain(`channel_id: ${CHANNEL} / 6件省略 / 最古: ${link(CHANNEL, a[0]!.id)}`);
  expect(work).toContain(`channel_id: ${second} / 3件省略 / 最古: ${link(second, b[0]!.id)}`);
  expect(work).not.toMatch(/本文|表示名|理由|連続失敗/);
  expect(work).not.toContain(OTHER);
  expect(sent.get(undefined)!.split("\n\n----------\n\n").slice(1)).toEqual([other.text, SYSTEM_NOTICE.routeFailure]);
  expect(router.size).toBe(0);
});

test("failed in-flight summaries merge with new posts; success leaves later arrivals alone", async () => {
  const attempts: string[] = [];
  let send = Promise.withResolvers<void>();
  const q = queue((text) => {
    attempts.push(text);
    return send.promise;
  });
  const a = posts(11);
  q.push(group(a));
  const failed = q.flush();
  const b = posts(12);
  q.push(group(b, second));
  await q.flush();
  expect(attempts).toHaveLength(1);
  send.reject(new Error("失敗の理由"));
  await failed;
  expect(q.size).toBe(23);
  send = Promise.withResolvers<void>();
  const retry = q.flush();
  const after = group(posts(2));
  q.push(after);
  send.resolve();
  await retry;
  expect(attempts[1]).toBe(
    group(b.slice(-1), second).text + "\nほか22件を省略\n" +
    `channel_id: ${CHANNEL} / 11件省略 / 最古: ${link(CHANNEL, a[0]!.id)}\n` +
    `channel_id: ${second} / 11件省略 / 最古: ${link(second, b[0]!.id)}`,
  );
  expect(q.size).toBe(2);
  await q.flush();
  expect(attempts[2]).toBe(after.text);
  expect(q.size).toBe(0);
});

test("a long run of single posts survives repeated failures without stale counts in the next run", async () => {
  const sent: string[] = [];
  let failing = true;
  const q = queue(async (text) => {
    if (failing) throw new Error("boom");
    sent.push(text);
  });
  for (let run = 0; run < 3; run++) {
    const batch = posts(500);
    failing = true;
    for (const [i, post] of batch.entries()) {
      q.push(group([post]));
      if (i % 100 === 8) await q.flush();
    }
    expect(q.size).toBe(500);
    failing = false;
    await q.flush();
    expect(sent[run]).toBe(
      group(batch.slice(-1)).text + "\nほか499件を省略\n" +
      `channel_id: ${CHANNEL} / 499件省略 / 最古: ${link(CHANNEL, batch[0]!.id)}`,
    );
    expect(q.size).toBe(0);
  }
});

test("an oversized summary retries whole channel rows without repeating the latest post", async () => {
  const sent: string[] = [];
  let failing = false;
  const q = queue(async (text) => {
    if (failing) throw new Error("boom");
    sent.push(text);
  });
  const batch = posts(100);
  const channels = batch.map((_, i) => String(BigInt(CHANNEL) + BigInt(i)));
  for (const [i, m] of batch.entries()) q.push(group([m], channels[i]));
  await q.flush();
  const remaining = q.size;
  expect(remaining).toBeGreaterThan(0);
  failing = true;
  const fresh = group(posts(10));
  q.push(fresh);
  await q.flush();
  expect(q.size).toBe(remaining + 10);
  failing = false;
  await q.flush();
  expect(q.size).toBe(0);
  expect(sent.every((s) => s.length <= MAX_MESSAGE_CHARS)).toBe(true);
  expect(sent[0]).toContain("ほか99件を省略");
  expect(sent[1]!.match(/message_id: \d+/g)).toEqual([`message_id: ${fresh.latest.id}`]);
  expect(sent[1]).toContain("ほか9件を省略");
  const original = sent.join("\n").split(fresh.text)[0]!;
  expect(Array.from(original.matchAll(/最古: https:\/\/discord.com\/channels\/\d+\/\d+\/\d+/g), (m) => m[0])).toEqual(
    batch.slice(0, -1).map((m, i) => `最古: ${link(channels[i]!, m.id)}`),
  );
});
