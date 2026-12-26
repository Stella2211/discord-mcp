import { expect, test } from "bun:test";
import { authorName, messageNotice, messageText, SYSTEM_NOTICE } from "../src/format";
import { CHANNEL, GUILD, msg, OTHER, TARGET } from "./support";

test("a large group keeps the newest ten message/author pairs and links to the latest post", () => {
  const posts = Array.from({ length: 12 }, (_, i) => msg({
    author: { id: i % 2 ? OTHER : TARGET, username: "member" },
    content: `進捗の共有です。作業番号: ${i + 1}`,
  }));
  const text = messageNotice("passthrough", GUILD, CHANNEL, posts);
  expect(text.split(/\r?\n/)).toHaveLength(1);
  expect(Array.from(text.matchAll(/message_id: \d+ \/ user_id: \d+/g), (match) => match[0])).toEqual(
    posts.slice(2).map((m) => `message_id: ${m.id} / user_id: ${m.author.id}`),
  );
  expect(text).toContain(`ほか2件 | https://discord.com/channels/${GUILD}/${CHANNEL}/${posts[11]!.id} |`);
  expect(text).toEndWith("内容は read_messages で読んでください。");
});

test("status alerts contain only the event type", () => {
  expect(SYSTEM_NOTICE).toEqual({
    modelFailure: "Discord: 判定モデルの連続失敗",
    routeFailure: "Discord: 宛先への送信の連続失敗",
    gatewayStopped: "Discord: 通知Botの停止",
  });
});

test("names, resolved mentions and filenames remain available to the decision model", () => {
  const m = msg({
    member: { nick: "田中" },
    content: `<@${TARGET}> 資料を確認してください`,
    mentions: [{ id: TARGET, username: "sato", global_name: "佐藤" }],
    attachments: [{ id: "1", filename: "資料.png", size: 2048 }],
  });
  expect(authorName(m)).toBe("田中");
  expect(messageText(m, 600)).toBe("@佐藤 資料を確認してください [添付: 資料.png]");
});
