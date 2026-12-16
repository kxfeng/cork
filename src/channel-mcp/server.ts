#!/usr/bin/env node
/**
 * Cork Channel MCP Server
 *
 * Runs inside Claude Code as a channel MCP server.
 * Bridges Claude Code ↔ Cork daemon via Unix Domain Socket.
 *
 * Environment variables:
 * - CORK_SESSION_KEY: session key for registration (required)
 * - CORK_SOCKET: UDS path (default: ~/.cork/cork.sock)
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { UdsClient } from "./uds-client.js";
import { channelInstructions } from "./instructions.js";

const sessionKey = process.env.CORK_SESSION_KEY;
const sockPath =
  process.env.CORK_SOCKET ||
  path.join(os.homedir(), ".cork", "cork.sock");

if (!sessionKey) {
  process.stderr.write("CORK_SESSION_KEY environment variable is required\n");
  process.exit(1);
}

// Per-subprocess JSON-line log. Stderr inside an MCP subprocess is captured
// by claude code and not easy to retrieve, so we keep our own file. All
// active sessions append to the same file; each line is tagged with
// sessionKey + pid so it can be grepped per-session and time-aligned with
// ~/.cork/logs/cork.log when debugging the MCP / channel handshake.
const logFile = path.join(os.homedir(), ".cork", "logs", "channel-mcp.log");
fs.mkdirSync(path.dirname(logFile), { recursive: true });

function log(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    sessionKey,
    pid: process.pid,
    event,
    ...fields,
  }) + "\n";
  try {
    fs.appendFileSync(logFile, line);
  } catch {
    // logging must never crash the bridge
  }
}

log("subprocess_started", { sockPath });

// Which platform this session talks to. Passed explicitly by the daemon: the
// session key is an opaque id and no longer spells out the channel.
const channelName = process.env.CORK_CHANNEL_NAME || "lark";
const platform = channelName.charAt(0).toUpperCase() + channelName.slice(1);
const slackReplyImages =
  "For an image between paragraphs in one Slack message, put `![Description](/abs/image.png)` " +
  "or `![Description](https://example.com/image.png)` on its own line in `text`. " +
  "Use an absolute path to a local PNG, JPEG, or GIF (wrap paths with spaces in `<...>`), " +
  "or a publicly accessible image URL. For separate attachments, pass absolute paths in `files`; " +
  "do not also list images already referenced in `text`.";

// Messages reach the model through the agent itself (cork sends them as user
// messages); this server carries only what the model sends back: the reply
// and cork tools.
const mcp = new Server(
  { name: "cork-channel", version: "0.1.0" },
  {
    capabilities: { tools: {} },
    instructions: channelInstructions({
      channelName,
      botName: process.env.CORK_BOT_NAME,
      botOpenId: process.env.CORK_BOT_OPEN_ID,
      ownerName: process.env.CORK_OWNER_NAME,
      ownerOpenId: process.env.CORK_OWNER_OPEN_ID,
    }),
  }
);

// Lark renders `<at user_id="ou_…"></at>` inside a message's Markdown as a real
// mention, anywhere in the text (measured: the name is filled in and the person
// notified). Telegram has no such thing, so only a Lark session is told.
const inlineAtHint =
  channelName === "lark"
    ? " To @mention someone in the middle of the text instead, write " +
      '`<at user_id="ou_…"></at>` there, with an id from the same places; ' +
      "a plain `@Name` stays plain text and notifies nobody."
    : "";

// Reply tool: Claude calls this to send a message back to the chat it came from
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description:
        `Send a reply message back to the ${platform} chat. ` +
        "The reply text supports Markdown. " + (channelName === "slack"
          ? slackReplyImages + " "
          : "To include an image, reference a local file inline as `![](/abs/path.png)` " +
            "and it is uploaded and shown at that spot. To attach other files, pass their paths in `files`. ") +
        "Returns the sent message's id (`sent (message_id: …)`), or `send error` " +
        "if it did not go out.",
      inputSchema: {
        type: "object" as const,
        properties: {
          text: {
            type: "string",
            description:
              "The reply text. Markdown is supported. " + (channelName === "slack"
                ? slackReplyImages + " "
                : "A local image referenced as `![](/abs/path.png)` is uploaded and inlined where it appears; " +
                  "references inside code blocks, remote URLs, and paths that do not exist are left as literal text. ") +
              "Empty with no `files` means you " +
              "have chosen not to answer: no message reaches the chat, and the " +
              "turn ends there. (Empty with `files` sends just the files.) " +
              "Use it for a message addressed to someone else, or an exchange " +
              "with nothing left in it — it says the same thing as silence and " +
              "costs a great deal less.",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: channelName === "slack"
              ? "Absolute paths of local images, videos, or other files to attach. Each is sent after the text."
              : "Absolute paths of local files to attach. Each is sent as its own message after the text. " +
                "Use this for documents and other non-image files; images are better inlined via `![](path)`.",
          },
          chatId: {
            type: "string",
            description:
              "The chat to send to, copied from the `chatId` of a `<channel>` " +
              "tag. Leave it out to answer in this session's own chat. Messages " +
              "from other chats reach you when those chats are linked to this " +
              "session; to answer one of them, pass its `chatId` — only this " +
              "session's own chat and chats linked to it are accepted. With " +
              "`replyToMessageId`, the quoted message must be in this same chat.",
          },
          replyToMessageId: {
            type: "string",
            description:
              "The `messageId` of the message this reply is about, copied from " +
              "the `<channel>` tag it arrived in. The reply then renders as a " +
              "quote showing who was replied to and a snippet of what they " +
              "said, which is worth doing in a busy group where a bare reply " +
              "reads as unattached — and worth skipping in a quiet chat, where " +
              "quoting every message is noise. " + (channelName === "slack"
                ? "To reply in an existing thread, quote a message received inside it, not its root. " +
                  "If Cork no longer remembers that message's thread, the reply quotes it from the main chat."
                : "Quoting a message inside an existing thread can send the reply into that thread."),
          },
          at: {
            type: "array",
            items: { type: "string" },
            description:
              "Open ids of people or bots to @mention at the head of the reply, " +
              "copied from a `<channel>` tag: its `senderId`, or an id in its " +
              "`mentions` (`Name=ou_…; …` — everyone that message @mentioned). " +
              "A quote " +
              "alone is easy to miss in a busy group; an @ notifies them and " +
              "names them in plain sight, so it is worth adding when answering " +
              "one person among several. Skip it in a direct message, where " +
              "there is nobody to distinguish from, and skip it when nothing " +
              "is being addressed to anyone in particular — an @ on every " +
              "message stops meaning anything. Only an id that appeared on a " +
              "channel tag works; a name on its own cannot be turned into one." +
              inlineAtHint,
          },
        },
        required: ["text"],
      },
    },
    {
      name: "cork",
      description:
        "Tell cork something, as a command. Cork answers at once; the text says " +
        "what it did or why it refused. Commands:\n" +
        "- `autopilot done` — for this session's autopilot run: you believe every " +
        "condition in GOAL.md is met, and EVIDENCE.md says where a reviewer can " +
        "confirm each one. Cork starts its evaluator, which reads GOAL.md, " +
        "EVIDENCE.md, the workspace and this session's recorded transcript — it " +
        "runs nothing, so cite files and lines, and commands you actually ran " +
        "with their output. The verdict arrives later as a message in this " +
        "session: not met comes with the reasons, to act on and call again; met " +
        "or impossible ends the run.\n" +
        "Anything else is refused with the list of commands.",
      inputSchema: {
        type: "object" as const,
        properties: {
          command: {
            type: "string",
            description: "The command, e.g. `autopilot done`.",
          },
        },
        required: ["command"],
      },
    },
  ],
}));


/**
 * How long a reply may take to go out. Long enough for uploading a few images
 * and files; past it the outcome is unknown and is reported as a failure.
 */
const REPLY_TIMEOUT_MS = 120_000;

function sendError() {
  return { content: [{ type: "text" as const, text: "send error" }], isError: true };
}
mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "reply") {
    const { text, files, chatId, replyToMessageId, at } = req.params.arguments as {
      text: string;
      files?: string[];
      chatId?: string;
      replyToMessageId?: string;
      // A bare string is what the tool took before it took several.
      at?: string | string[];
    };
    const atIds = (Array.isArray(at) ? at : at ? [at] : []).filter(
      (v) => typeof v === "string" && v
    );
    log("reply_tool_called", {
      contentLen: text.length,
      files: files?.length ?? 0,
      // Logged as a flag, not a value: enough to tell a dropped parameter from
      // one the model never sent, without putting a member's id in the log.
      at: atIds.length,
      udsConnected: udsClient.connected,
    });
    // Waits for the daemon to say whether the message went out, so the model
    // learns of a failure and gets the id of what it sent — something to quote
    // with replyToMessageId later. Any failure is just "send error": what went
    // wrong is in cork's log, and the model can only retry or move on.
    try {
      await untilConnected();
      const res = await udsClient.request(
        {
          type: "reply",
          corkSessionKey: sessionKey!,
          content: text,
          ...(files?.length ? { files } : {}),
          ...(typeof chatId === "string" && chatId ? { chatId } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(atIds.length ? { at: atIds } : {}),
        },
        REPLY_TIMEOUT_MS
      );
      const ok = res.ok === true;
      log("reply_answered", { ok });
      if (!ok) return sendError();
      const id = typeof res.messageId === "string" && res.messageId ? res.messageId : "";
      return {
        content: [{ type: "text" as const, text: id ? `sent (message_id: ${id})` : "sent" }],
      };
    } catch (err) {
      log("reply_send_failed", { err: (err as Error).message });
      return sendError();
    }
  }
  if (req.params.name === "cork") {
    const { command } = (req.params.arguments ?? {}) as { command?: unknown };
    const text = typeof command === "string" ? command.trim() : "";
    log("cork_tool_called", { command: text.slice(0, 80), udsConnected: udsClient.connected });
    try {
      await untilConnected();
      const res = await udsClient.request({
        type: "command",
        corkSessionKey: sessionKey!,
        command: text,
      });
      const ok = res.ok === true;
      log("cork_tool_answered", { ok });
      return {
        content: [{ type: "text" as const, text: String(res.text ?? (ok ? "ok" : "refused")) }],
        ...(ok ? {} : { isError: true }),
      };
    } catch (err) {
      log("cork_tool_failed", { err: (err as Error).message });
      return {
        content: [{ type: "text" as const, text: `cork did not answer: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
  throw new Error(`unknown tool: ${req.params.name}`);
});

/** Wait out a cork restart, briefly, before a tool call gives up. */
async function untilConnected(maxMs = 20_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!udsClient.connected && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

// UDS client: connects to cork daemon
const udsClient = new UdsClient(sockPath, sessionKey);

udsClient.on("connected", () => log("uds_connected"));
udsClient.on("error", (err: Error) => log("uds_error", { err: err.message }));

/**
 * Stay connected to the cork daemon for as long as this process lives. Cork
 * restarts under a running agent (a Codex thread outlives it), and a reply
 * sent after that must still reach the new daemon.
 */
const RECONNECT_MS = 2000;
let connecting = false;
async function connectToCork(): Promise<void> {
  if (connecting) return;
  connecting = true;
  for (let attempt = 1; !udsClient.connected; attempt++) {
    try {
      await udsClient.connect();
      log("uds_connected_after", { attempt });
    } catch (err) {
      if (attempt === 1 || attempt % 30 === 0) log("uds_connect_failed", { attempt, err: (err as Error).message });
      await new Promise((r) => setTimeout(r, RECONNECT_MS));
    }
  }
  connecting = false;
}

udsClient.on("disconnected", () => {
  log("uds_disconnected");
  setTimeout(() => void connectToCork(), RECONNECT_MS);
});

void connectToCork();

// Start: connect MCP stdio
async function main() {
  log("mcp_connecting_stdio");
  await mcp.connect(new StdioServerTransport());
  log("mcp_stdio_connected");
}

main().catch((err) => {
  log("fatal", { err: (err as Error).message });
  process.stderr.write(`cork-channel fatal: ${err}\n`);
  process.exit(1);
});
