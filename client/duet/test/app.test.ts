import { describe, expect, test } from "bun:test";
import type { APIMessage } from "@discord-mcp/discord";
import { Notifier } from "../src/app";
import type { Config } from "../src/config";
import type { DecisionInput, DecisionModel } from "../src/decision";
import { DecisionError } from "../src/decision/types";
import { Directory } from "../src/directory";
import { BOT, CHANNEL, FakeClock, flushPromises, GUILD, msg, OTHER, TARGET } from "./support";

const config = {
  TARGET_USER_ID: TARGET,
  ALLOWED_GUILD_IDS: [],
  IGNORE_CHANNEL_IDS: [],
  STRICT_NOTIFY: false,
  KEYWORDS: [],
  INCLUDE_BOT_MESSAGES: false,
  NOTIFY_BOT_MENTIONS: true,
  NOTIFY_EVERYONE: false,
  DECISION_HISTORY_MESSAGES: 20,
  DECISION_DEBOUNCE_SECONDS: 20,
  DECISION_MAX_WAIT_SECONDS: 60,
} as unknown as Config;

function setup(opts: {
  noModel?: boolean;
  images?: boolean;
  fetchImage?: typeof fetch;
  debug?: string[];
  history?: APIMessage[];
  absent?: boolean;
  routes?: Map<string, string>;
  strict?: boolean;
  filters?: Partial<Pick<Config, "KEYWORDS" | "NOTIFY_EVERYONE" | "NOTIFY_ALL_CHANNEL_IDS">>;
  decide?: (i: DecisionInput) => Promise<{ relevant: boolean; reason: string }>;
} = {}) {
  const clock = new FakeClock();
  const pushed: string[] = [];
  const routes: (string | undefined)[] = [];
  const inputs: DecisionInput[] = [];
  const gets: { path: string; query: unknown }[] = [];
  const rest = {
    get: (async (path: string, query?: unknown) => {
      gets.push({ path, query });
      if (path.startsWith(`/channels/${CHANNEL}/messages`)) return [...(opts.history ?? [])].reverse();
      if (path === `/guilds/${GUILD}/members/${TARGET}` && !opts.absent) return { roles: [] };
      throw Object.assign(new Error("not found"), { status: 404 });
    }) as any,
  };
  const directory = new Directory(rest, TARGET, clock.now);
  directory.onDispatch("GUILD_CREATE", { id: GUILD, name: "社内", channels: [{ id: CHANNEL, type: 0, name: "dev" }] });
  const model: DecisionModel = {
    name: "test-model",
    decide: async (i) => {
      inputs.push(i);
      return (opts.decide ?? (async () => ({ relevant: true, reason: "質問されている" })))(i);
    },
  };
  const n = new Notifier({
    config: { ...config, ...opts.filters, DECISION_IMAGES: !!opts.images, DUET_ROUTES: opts.routes, STRICT_NOTIFY: !!opts.strict } as Config,
    fetchImage: opts.fetchImage,
    rest,
    directory,
    model: opts.noModel ? null : model,
    queue: { push: (t, r) => void (pushed.push(typeof t === "string" ? t : t.text), routes.push(r)) },
    log: () => {},
    debug: opts.debug ? (m) => void opts.debug!.push(m) : undefined,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { n, clock, pushed, routes, inputs, gets, directory };
}

const user = (id: string, name = id) => ({ id, username: name, global_name: null });

function expectedNotice(label: string, ...posts: APIMessage[]) {
  const last = posts.at(-1)!;
  const ids = posts.map((m) => `message_id: ${m.id} / user_id: ${m.author.id}`).join(", ");
  return `Discord: ${label} | guild_id: ${GUILD} / channel_id: ${last.channel_id} | ${ids} | ` +
    `https://discord.com/channels/${GUILD}/${last.channel_id}/${last.id} | 内容は read_messages で読んでください。`;
}

describe("Notifier", () => {
  test("STRICT_NOTIFY: only bot mentions and replies to the bot are pushed, nothing goes to the model", async () => {
    for (const noModel of [false, true]) {
      const t = setup({ strict: true, noModel });
      t.n.botUserId = BOT;
      await t.n.handleMessage(msg({ mentions: [user(TARGET)] }));
      await t.n.handleMessage(msg({ content: "ふつうの投稿" }));
      await t.n.handleMessage(msg({ author: { ...user(OTHER), bot: true }, content: "Bot の投稿" }));
      t.clock.advance(120_000);
      await flushPromises();
      expect(t.pushed).toEqual([]);
      expect(t.inputs).toEqual([]);
      await t.n.handleMessage(msg({ mentions: [user(BOT)] }));
      await t.n.handleMessage(msg({ author: { ...user(OTHER), bot: true }, referenced_message: msg({ author: user(BOT) }) }));
      expect(t.pushed.length).toBe(2);
      expect(t.pushed[0]).toContain("Botへのメンション");
      expect(t.pushed[1]).toContain("Botの投稿への返信");
      expect(t.n.pendingChannels).toBe(0);
    }
  });
  const role = "400000000000000001";
  const directCases: [string, Partial<APIMessage>, Parameters<typeof setup>[0]?][] = [
    ["あなたへのメンション", { mentions: [user(TARGET, "stella")] }],
    ["あなたのロールへのメンション", { mention_roles: [role] }],
    ["あなたの投稿への返信", { type: 19, referenced_message: msg({ author: user(TARGET) }) }],
    ["Botへのメンション", { mentions: [user(BOT)] }],
    ["Botの投稿への返信", { type: 19, referenced_message: msg({ author: user(BOT) }) }, { strict: true }],
    ["全投稿を通知するチャンネル", {}, { strict: true, filters: { NOTIFY_ALL_CHANNEL_IDS: [CHANNEL] } }],
    ["@everyone / @here", { mention_everyone: true }, { filters: { NOTIFY_EVERYONE: true } }],
    ["キーワード", {}, { filters: { KEYWORDS: ["レビュー"] } }],
  ];
  for (const [label, fields, opts] of directCases) {
    test(`direct: ${label} sends only a one-line reference, without fetching display context`, async () => {
      const t = setup({ ...opts, routes: new Map([[CHANNEL, "work"]]) });
      t.n.botUserId = BOT;
      t.directory.onDispatch("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: user(TARGET), roles: [role] });
      const m = msg({
        content: "レビューお願いします。\n画面を添付します。",
        member: { nick: "佐藤" },
        attachments: [{ id: "1", filename: "画面.png", size: 1024, url: "https://cdn.discordapp.com/attachments/1/2/screen.png" }],
        embeds: [{ image: { url: "https://example.com/image.png" } }],
        ...fields,
      });
      await t.n.handleMessage(m);
      expect(t.pushed).toEqual([expectedNotice(label, m)]);
      expect(t.routes).toEqual(["work"]);
      expect(t.gets.some((g) => g.path.endsWith("/messages"))).toBe(false);
      expect(t.inputs).toEqual([]);
      expect(t.n.pendingChannels).toBe(0);
    });
  }

  test("other posts are debounced per channel and judged together", async () => {
    const a = msg({ content: "API の仕様変わった?" });
    const b = msg({ author: user("200000000000000004", "田中"), content: "誰か分かる?" });
    const t = setup({ history: [a] }); // 履歴にはまだ b がない
    await t.n.handleMessage(a);
    t.clock.advance(10_000);
    await t.n.handleMessage(b);
    t.clock.advance(19_000);
    expect(t.inputs.length).toBe(0);
    t.clock.advance(1_000);
    await flushPromises();
    await flushPromises();
    expect(t.inputs.length).toBe(1);
    expect(t.inputs[0]!.messages.map((m) => [m.content, m.isNew])).toEqual([
      ["API の仕様変わった?", true],
      ["誰か分かる?", true],
    ]);
    expect(t.pushed).toEqual([expectedNotice("関係がありそうな投稿", a, b)]);
  });

  test("a busy channel is judged by the max wait", async () => {
    const t = setup();
    for (let i = 0; i < 8; i++) {
      await t.n.handleMessage(msg({ content: `m${i}` }));
      t.clock.advance(10_000);
    }
    await flushPromises();
    await flushPromises();
    expect(t.inputs.length).toBe(1);
  });

  test("skips the model when she already replied after the posts", async () => {
    const a = msg({ content: "質問" });
    const mine = msg({ author: user(TARGET) });
    const t = setup({ history: [a, mine] });
    await t.n.handleMessage(a);
    t.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t.inputs.length).toBe(0);
    expect(t.pushed.length).toBe(0);
  });

  test("a relevant pending post is still judged on schedule after an adjacent mention", async () => {
    const pending = msg({ content: "仕様を確認したい" });
    const mention = msg({ content: "別の質問です", mentions: [user(TARGET)] });
    const t = setup({ history: [pending, mention] });

    await t.n.handleMessage(pending);
    t.clock.advance(10_000);
    await t.n.handleMessage(mention);
    expect(t.pushed).toEqual([expectedNotice("あなたへのメンション", mention)]);
    expect(t.gets.some((g) => g.path.endsWith("/messages"))).toBe(false);
    expect(t.inputs).toHaveLength(0);

    t.clock.advance(10_000);
    await flushPromises();
    await flushPromises();
    expect(t.gets.filter((g) => g.path.endsWith("/messages"))).toEqual([
      { path: `/channels/${CHANNEL}/messages`, query: { limit: config.DECISION_HISTORY_MESSAGES } },
    ]);
    expect(t.inputs).toHaveLength(1);
    expect(t.inputs[0]!.messages.map((m) => [m.content, m.isNew])).toEqual([
      [pending.content, true],
      [mention.content, false],
    ]);
    expect(t.pushed).toEqual([
      expectedNotice("あなたへのメンション", mention),
      expectedNotice("関係がありそうな投稿", pending),
    ]);
    expect(t.n.pendingChannels).toBe(0);
  });

  test("only the exact ID notified immediately is removed from a pending batch", async () => {
    const t = setup({ noModel: true });
    const other = msg();
    const pending = msg();
    const mention = { ...pending, mentions: [user(TARGET)] };
    await t.n.handleMessage(other);
    await t.n.handleMessage(pending);
    await t.n.handleMessage(mention);
    await t.n.flushChannel(CHANNEL);
    expect(t.pushed).toEqual([
      expectedNotice("あなたへのメンション", mention),
      expectedNotice("判定なしで通知", other),
    ]);
    expect(t.n.pendingChannels).toBe(0);
  });

  test("posts in a channel she cannot view are not notified", async () => {
    const SECRET = "110000000000000009";
    const t = setup();
    t.directory.onDispatch("GUILD_CREATE", {
      id: GUILD,
      name: "社内",
      owner_id: OTHER,
      roles: [{ id: GUILD, name: "@everyone", permissions: String((1 << 10) | (1 << 11)), position: 0 }],
      channels: [
        { id: CHANNEL, type: 0, name: "dev" },
        { id: SECRET, type: 0, name: "admin", permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: String(1 << 10) }] },
      ],
    });
    await t.n.handleMessage(msg({ channel_id: SECRET, mentions: [user(TARGET)] }));
    expect(t.pushed.length).toBe(0);
    await t.n.handleMessage(msg({ mentions: [user(TARGET)] }));
    expect(t.pushed.length).toBe(1);
  });

  test("a private thread she has not joined is skipped, but a mention of her there is notified", async () => {
    const THREAD = "120000000000000001";
    const t = setup();
    t.directory.onDispatch("GUILD_CREATE", {
      id: GUILD,
      name: "社内",
      owner_id: OTHER,
      roles: [{ id: GUILD, name: "@everyone", permissions: String(1 << 10), position: 0 }],
      channels: [{ id: CHANNEL, type: 0, name: "dev" }],
      threads: [{ id: THREAD, type: 12, name: "非公開", parent_id: CHANNEL }],
    });
    // 参加していない（Get Thread Member が 404）ので、ふつうの投稿は判定にも回さない。この答えは控えられる
    await t.n.handleMessage(msg({ channel_id: THREAD, content: "相談" }));
    expect(t.gets.filter((g) => g.path === `/channels/${THREAD}/thread-members/${TARGET}`).length).toBe(1);
    t.clock.advance(60_000);
    await flushPromises();
    expect(t.inputs.length).toBe(0);
    expect(t.pushed.length).toBe(0);
    // メンションは本人をスレッドに加えるので、控えの「参加していない」に関わらず通知する
    await t.n.handleMessage(msg({ channel_id: THREAD, mentions: [user(TARGET)] }));
    expect(t.pushed.length).toBe(1);
    expect(t.pushed[0]).toContain("あなたへのメンション");
  });

  test("after she is added to a private thread, ordinary posts there are delivered again", async () => {
    const THREAD = "120000000000000001";
    const t = setup({ noModel: true });
    t.directory.onDispatch("GUILD_CREATE", {
      id: GUILD,
      name: "社内",
      owner_id: OTHER,
      roles: [{ id: GUILD, name: "@everyone", permissions: String(1 << 10), position: 0 }],
      channels: [{ id: CHANNEL, type: 0, name: "dev" }],
      threads: [{ id: THREAD, type: 12, name: "非公開", parent_id: CHANNEL }],
    });
    await t.n.handleMessage(msg({ channel_id: THREAD, content: "前の相談" }));
    t.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t.pushed.length).toBe(0);
    // 他の人が本人をスレッドに加えた（RECIPIENT_ADD）。この投稿そのものはシステムメッセージなので知らせない
    t.n.onDispatch("MESSAGE_CREATE", msg({ channel_id: THREAD, type: 1, mentions: [user(TARGET)] }));
    await flushPromises();
    const followup = msg({ channel_id: THREAD, content: "続きの相談" });
    await t.n.handleMessage(followup);
    t.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t.pushed).toEqual([expectedNotice("判定なしで通知", followup)]);
    expect(t.gets.filter((g) => g.path === `/channels/${THREAD}/thread-members/${TARGET}`).length).toBe(1);
  });

  test("nothing is notified when she is not in the server", async () => {
    const t = setup({ absent: true });
    await t.n.handleMessage(msg({ mentions: [user(TARGET)] }));
    expect(t.pushed.length).toBe(0);
  });

  test("not relevant pushes nothing; failures notify unjudged, plus one warning", async () => {
    const t = setup({
      decide: async () => {
        throw new DecisionError("Clef が 429 を返した（使用量の上限）");
      },
    });
    const posts = Array.from({ length: 4 }, (_, i) => msg({ content: `質問その${i + 1}` }));
    for (const m of posts) {
      await t.n.handleMessage(m);
      t.clock.advance(20_000);
      await flushPromises();
      await flushPromises();
    }
    expect(t.inputs.length).toBe(4);
    // 判定できなかった投稿は捨てずに未判定で知らせる。3回続いたところで警告を1回だけ足す
    const expected = posts.map((m) => expectedNotice("判定エラー（未判定）", m));
    expected.splice(3, 0, "Discord: 判定モデルの連続失敗");
    expect(t.pushed).toEqual(expected);

    const t2 = setup({ decide: async () => ({ relevant: false, reason: "雑談" }) });
    await t2.n.handleMessage(msg());
    t2.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t2.inputs.length).toBe(1);
    expect(t2.pushed.length).toBe(0);
  });

  test("her own posts are marked for the model", async () => {
    const mine = msg({ author: user(TARGET, "stella"), content: "あとで見ます" });
    const a = msg({ author: user(OTHER, "bob"), content: "ありがとう" });
    const t = setup({ history: [mine, a] });
    await t.n.handleMessage(a);
    t.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t.inputs[0]!.messages.map((m) => [m.author, m.isTarget])).toEqual([
      ["stella", true],
      ["bob", false],
    ]);
    expect(t.inputs[0]!.messages.map((m) => m.isNew)).toEqual([false, true]);
    expect(t.pushed).toEqual([expectedNotice("関係がありそうな投稿", a)]);
  });

  test("her own post mentioning the bot is notified; other own posts are ignored and logged without the body", async () => {
    const debug: string[] = [];
    const t = setup({ debug });
    t.n.onDispatch("READY", { user: { id: BOT } });
    const asked = msg({ author: user(TARGET, "stella"), content: `<@${BOT}> これ調べて`, mentions: [user(BOT, "discord-mcp")] });
    await t.n.handleMessage(asked);
    expect(t.pushed.length).toBe(1);
    expect(t.pushed[0]).toContain("Botへのメンション");
    expect(debug).toEqual([]);

    const plain = msg({ author: user(TARGET, "stella"), content: "ひみつの本文" });
    await t.n.handleMessage(plain);
    expect(t.pushed.length).toBe(1);
    expect(debug).toEqual([`notifier: 無視（self、channel ${CHANNEL}, message ${plain.id}）`]);
    expect(debug.join("")).not.toContain("ひみつの本文");
  });

  test("images of the new posts go to the model when DECISION_IMAGES is on; the url is in the text otherwise", async () => {
    const fetched: string[] = [];
    const fetchImage = (async (u: string | URL | Request) => (fetched.push(String(u)), new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }))) as typeof fetch;
    const att = (name: string) => [{ id: "9", filename: name, size: 3, content_type: "image/png", url: `https://cdn.discordapp.com/attachments/1/2/${name}` }];

    const on = setup({ images: true, fetchImage });
    const screen = msg({ content: "エラー画面です", attachments: att("err.png") });
    await on.n.handleMessage(screen);
    on.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(fetched).toEqual(["https://cdn.discordapp.com/attachments/1/2/err.png"]);
    expect(on.inputs[0]!.attachedImages).toEqual([{ url: fetched[0]!, mediaType: "image/png", base64: "AQID" }]);
    expect(on.inputs[0]!.messages[0]!.images).toEqual([{ url: fetched[0]!, filename: "err.png" }]);
    expect(on.pushed).toEqual([expectedNotice("関係がありそうな投稿", screen)]);

    const off = setup({ fetchImage });
    await off.n.handleMessage(msg({ content: "エラー画面です", attachments: att("err2.png") } as any));
    off.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(off.inputs[0]!.attachedImages).toBeUndefined();
    expect(fetched.length).toBe(1);
    expect(off.inputs[0]!.messages[0]!.images![0]!.url).toContain("err2.png");
  });

  test("without a model, every post is passed through unjudged, batched per channel", async () => {
    const t = setup({ noModel: true });
    const a = msg({ content: "ただの雑談" });
    const b = msg({ author: user(TARGET), content: "もうひとつ" });
    await t.n.handleMessage(a);
    await t.n.handleMessage(b);
    expect(t.pushed.length).toBe(0);
    t.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(t.pushed).toEqual([expectedNotice("判定なしで通知", a, b)]);
    expect(t.inputs.length).toBe(0);
  });

  test("without a model, a mention is still pushed at once and not repeated", async () => {
    const t = setup({ noModel: true });
    await t.n.handleMessage(msg({ mentions: [user(TARGET)] }));
    expect(t.pushed.length).toBe(1);
    t.clock.advance(60_000);
    await flushPromises();
    expect(t.pushed.length).toBe(1);
  });

  test("without a model her own posts are passed through; with a model they are still ignored; the bot's own never", async () => {
    const none = setup({ noModel: true });
    none.n.onDispatch("READY", { user: { id: BOT } });
    const mine = msg({ author: user(TARGET, "stella"), content: "自分の投稿" });
    await none.n.handleMessage(mine);
    await none.n.handleMessage(msg({ author: user(BOT, "bot"), content: "Bot の投稿" }));
    none.clock.advance(20_000);
    await flushPromises();
    await flushPromises();
    expect(none.pushed).toEqual([expectedNotice("判定なしで通知", mine)]);

    const withModel = setup();
    await withModel.n.handleMessage(msg({ author: user(TARGET, "stella"), content: "自分の投稿" }));
    withModel.clock.advance(60_000);
    await flushPromises();
    expect(withModel.inputs.length).toBe(0);
    expect(withModel.pushed.length).toBe(0);
  });

  test("a mention goes to the route of its channel or server, others to the default", async () => {
    const t = setup({ routes: new Map([[GUILD, "work"]]) });
    await t.n.handleMessage(msg({ content: `<@${TARGET}> お願い`, mentions: [user(TARGET, "stella")] }));
    expect(t.routes).toEqual(["work"]);
    const d = setup({ routes: new Map([["100000000000000999", "work"]]) });
    await d.n.handleMessage(msg({ content: `<@${TARGET}> お願い`, mentions: [user(TARGET, "stella")] }));
    expect(d.routes).toEqual([undefined]);
  });
  test("judged notices use the route; the failure alert uses the default", async () => {
    const t = setup({ routes: new Map([[CHANNEL, "work"]]), decide: async () => { throw new DecisionError("x"); } });
    for (let i = 0; i < 3; i++) {
      await t.n.handleMessage(msg({ content: "質問です" }));
      await t.n.flushChannel(CHANNEL);
      t.clock.advance(1000);
    }
    expect(t.routes).toEqual(["work", "work", "work", undefined]);
  });

  describe("route of a thread, passthrough and judged notices", () => {
    const THREAD = "110000000000000099";
    const inThread = (over: Partial<APIMessage> = {}) => msg({ channel_id: THREAD, ...over });
    const withThread = (t: ReturnType<typeof setup>) =>
      t.directory.onDispatch("THREAD_CREATE", { id: THREAD, type: 11, name: "相談", guild_id: GUILD, parent_id: CHANNEL });

    test("a mention in a thread takes the route of its parent channel", async () => {
      const t = setup({ routes: new Map([[CHANNEL, "work"]]) });
      withThread(t);
      await t.n.handleMessage(inThread({ content: `<@${TARGET}> お願い`, mentions: [user(TARGET, "stella")] }));
      expect(t.routes).toEqual(["work"]);
    });

    test("a passthrough notice (no decision model) carries the route", async () => {
      const t = setup({ noModel: true, routes: new Map([[CHANNEL, "work"]]) });
      withThread(t);
      await t.n.handleMessage(inThread({ content: "質問です" }));
      t.clock.advance(20_000);
      await flushPromises();
      await flushPromises();
      expect(t.pushed.length).toBe(1);
      expect(t.routes).toEqual(["work"]);
    });

    test("a relevant (judged) notice carries the route", async () => {
      const t = setup({ routes: new Map([[CHANNEL, "work"]]) });
      withThread(t);
      await t.n.handleMessage(inThread({ content: "質問です" }));
      t.clock.advance(20_000);
      await flushPromises();
      await flushPromises();
      expect(t.inputs.length).toBe(1);
      expect(t.pushed.length).toBe(1);
      expect(t.pushed[0]).toContain("関係がありそうな投稿");
      expect(t.routes).toEqual(["work"]);
    });
  });
});
