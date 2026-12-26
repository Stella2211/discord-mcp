// 投稿を、判定モデル用の1行と、Duet への通知文に整形する
import { cleanBody, clean, displayName, type APIMessage } from "@discord-mcp/discord";
import { WHY_LABEL } from "./filter";

// <@123> を @表示名 に置き換える（メンション一覧にある人だけ）。ほかの <...> は cleanBody が ‹...› にする
function resolveMentions(msg: Pick<APIMessage, "content" | "mentions">): string {
  return msg.content.replace(/<@!?(\d{15,21})>/g, (m, id: string) => {
    const u = msg.mentions.find((x) => x.id === id) as (APIMessage["mentions"][number] & { member?: { nick?: string | null } }) | undefined;
    return u ? `@${displayName(u, u.member?.nick)}` : m;
  });
}

export function authorName(msg: Pick<APIMessage, "author" | "member">): string {
  return displayName(msg.author, msg.member?.nick);
}

export function messageText(msg: APIMessage, max = 1000): string {
  let text = cleanBody(resolveMentions(msg), max);
  if (msg.attachments.length > 0) {
    const names = msg.attachments.slice(0, 3).map((a) => clean(a.filename, 60));
    text += `${text ? " " : ""}[添付: ${names.join(", ")}${msg.attachments.length > 3 ? ` ほか${msg.attachments.length - 3}件` : ""}]`;
  }
  if (!text && msg.embeds.length > 0) text = `[埋め込み ${msg.embeds.length}件]`;
  return text || "(本文なし)";
}

const NOTICE_LABEL = {
  ...WHY_LABEL,
  relevant: "関係がありそうな投稿",
  unjudged: "判定エラー（未判定）",
  passthrough: "判定なしで通知",
};

// 投稿にひも付かない運用通知は既定の宛先に届く。エラーや宛先名は載せない。
export const SYSTEM_NOTICE = {
  modelFailure: "Discord: 判定モデルの連続失敗",
  routeFailure: "Discord: 宛先への送信の連続失敗",
  gatewayStopped: "Discord: 通知Botの停止",
} as const;

export const BACKLOG_THRESHOLD = 10;

export interface PostNotice {
  count: number;
  oldestId: string;
  latest: { guildId: string; channelId: string; id: string; text: string };
  text: string;
}

// 判定待ちの間に即時通知が先に届くこともある。順序の比較には投稿 ID を使い、投稿自体はキューに残さない。
export function messageNotice(
  kind: keyof typeof NOTICE_LABEL,
  guildId: string,
  channelId: string,
  messages: readonly { id: string; author: { id: string } }[],
): PostNotice {
  let oldestId = messages[0]!.id;
  let newest = messages[0]!;
  for (const m of messages) {
    if (BigInt(m.id) < BigInt(oldestId)) oldestId = m.id;
    if (BigInt(m.id) > BigInt(newest.id)) newest = m;
  }
  const line = (shown: typeof messages) => {
    const ids = shown.map((m) => `message_id: ${m.id} / user_id: ${m.author.id}`).join(", ");
    const link = `https://discord.com/channels/${guildId}/${channelId}/${newest.id}`;
    return `Discord: ${NOTICE_LABEL[kind]} | guild_id: ${guildId} / channel_id: ${channelId} | ${ids} | ${link} | 内容は read_messages で読んでください。`;
  };
  const latest = { guildId, channelId, id: newest.id, text: line([newest]) };
  const count = messages.length;
  return { count, oldestId, latest, text: count > 1 && count < BACKLOG_THRESHOLD ? line(messages) : latest.text };
}
