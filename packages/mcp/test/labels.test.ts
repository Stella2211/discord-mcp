import { expect, test } from "bun:test";
import type { APIMessage, APIUser } from "@discord-mcp/discord";
import { authorLabel, messageBlock } from "../src/tools/common";

const author: APIUser = { id: "123", username: "username", global_name: "日本語名" };
const bot = { ...author, bot: true };

test("author labels put the user id before a Japanese display name", () => {
  expect(authorLabel({ author })).toBe("user_id 123 | 日本語名");
  expect(authorLabel({ author: bot })).toBe("user_id 123・Bot | 日本語名");
  expect(authorLabel({ author: bot, webhook_id: "456" })).toBe("user_id 123・Webhook | 日本語名");
});

test("author labels sanitize ASCII and fullwidth delimiters in display names", () => {
  expect(authorLabel({ author, member: { nick: "田中(制作)|東京" } })).toBe("user_id 123 | 田中〔制作〕／東京");
  expect(authorLabel({ author: { ...author, global_name: "佐藤（広報）｜大阪" } })).toBe("user_id 123 | 佐藤〔広報〕／大阪");
});

test("author labels preserve the unknown-name fallback", () => {
  expect(authorLabel({ author: { id: "123", username: "" } })).toBe("user_id 123 | 〔不明〕");
});

test("reply labels use the same author label and keep display-name selection", () => {
  const message: APIMessage = {
    id: "999",
    channel_id: "100",
    author: { id: "321", username: "返信者" },
    content: "本文",
    timestamp: "2026-11-18T03:00:00.000Z",
    type: 0,
    mentions: [],
    mention_roles: [],
    mention_everyone: false,
    attachments: [],
    embeds: [],
  };
  const referenced_message = {
    ...message,
    id: "456",
    author: { ...bot, global_name: "お知らせ（朝）|広報" },
    member: { nick: "別名" },
  };

  expect(messageBlock({ ...message, referenced_message }, 1000)).toContain(
    "user_id 321 | 返信者 | 返信先 456（user_id 123・Bot | お知らせ〔朝〕／広報）\n  本文",
  );
  expect(messageBlock({ ...message, message_reference: { message_id: "456" } }, 1000)).toContain("| 返信先 456\n  本文");
});
