import { McpServer } from "@modelcontextprotocol/server";
import { createRest, type Rest } from "@discord-mcp/discord";
import type { AgentBinding } from "./agents";
import { registerDiscordEvents, type EventCallbacks } from "./events/protocol";
import { registerInbox } from "./inbox/api";
import { registerAddReaction } from "./tools/add-reaction";
import { createContext, type ToolContext } from "./tools/common";
import { registerGetAttachment } from "./tools/get-attachment";
import { registerListChannels } from "./tools/list-channels";
import { registerListGuilds } from "./tools/list-guilds";
import { registerReadMessages } from "./tools/read-messages";
import { registerEditMessage, registerReplyToMessage, registerSendMessage } from "./tools/send";
import { registerSearchMessages } from "./tools/search-messages";

// 9ツールを登録する。読み取り5つ（list_guilds, list_channels, read_messages, search_messages, get_attachment）と、
// 書き込み4つ（send_message, reply_to_message, edit_message, add_reaction）。
// 使う Bot は接続者から決まる（AGENTS_JSON のバインディング。agents.ts）。ツールの入力では選べない。
// AGENTS_JSON が無い構成では従来どおり DISCORD_BOT_TOKEN の単一 Bot
export function createServer(env: Env, rest?: Rest, agent?: AgentBinding, events?: EventCallbacks, executionCtx?: ExecutionContext, requestSignal?: AbortSignal): McpServer {
  const ctx: ToolContext = createContext(env, rest ?? createRest({ token: agent ? agent.token : env.DISCORD_BOT_TOKEN }), agent);
  const server = new McpServer({ name: "discord-mcp", version: "0.1.0" });
  registerListGuilds(server, ctx);
  registerListChannels(server, ctx);
  registerReadMessages(server, ctx);
  registerSearchMessages(server, ctx);
  registerGetAttachment(server, ctx);
  registerSendMessage(server, ctx);
  registerReplyToMessage(server, ctx);
  registerEditMessage(server, ctx);
  registerAddReaction(server, ctx);
  registerInbox(server, env, agent, executionCtx, requestSignal);
  if (events) registerDiscordEvents(server, events);
  return server;
}
