#!/usr/bin/env node

import { Command } from "commander";

// A listing long enough to page is a listing someone pipes into `head` or
// `less`, and when the reader exits first node's default is to throw the
// broken pipe as an unhandled error — a stack trace where the output simply
// ended. Exit quietly instead; the reader got what it asked for.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});

const program = new Command();

program
  .name("cork")
  .description(
    "CLI daemon that bridges IM channels to Claude Code subprocesses"
  )
  .version("0.1.0");

program
  .command("setup [channel]")
  .description("Configure lark, telegram, or slack (defaults to lark)")
  .action(async (channel?: string) => {
    const { setupCommand } = await import("./commands/setup.js");
    await setupCommand(channel);
  });

program
  .command("start")
  .description("Start the cork daemon")
  .option("--foreground", "Run in foreground mode (interactive)")
  .option("--daemon", "Managed background mode, set by launchd/systemd (internal)")
  .action(async (opts) => {
    if (opts.foreground || opts.daemon) {
      const { startForeground } = await import("./commands/start.js");
      await startForeground();
    } else {
      const { startBackground } = await import("./commands/start.js");
      await startBackground();
    }
  });

program
  .command("stop")
  .description("Stop the cork daemon")
  .action(async () => {
    const { stopDaemon } = await import("./commands/lifecycle.js");
    await stopDaemon();
  });

program
  .command("restart")
  .description("Restart the cork daemon (stop + start)")
  .action(async () => {
    const { restartDaemon } = await import("./commands/lifecycle.js");
    await restartDaemon();
  });

program
  .command("migrate-sessions")
  .description(
    "One-shot: convert pre-uuid session records to the per-session directory layout"
  )
  .action(async () => {
    const { migrateSessionsCommand } = await import(
      "./commands/migrate-sessions.js"
    );
    migrateSessionsCommand();
  });

program
  .command("status")
  .description("Show daemon status and session count")
  .action(async () => {
    const { showStatus } = await import("./commands/lifecycle.js");
    await showStatus();
  });

const session = program.command("session").description("Manage sessions");

session
  .command("list")
  .description("List sessions with workspace, context, and attach command")
  .action(async () => {
    const { sessionList } = await import("./commands/session.js");
    await sessionList();
  });

session
  .command("create")
  .description("Create and warm a Claude Code session for a chat")
  .requiredOption("--chat <chatId>", "Chat id to create a session for")
  .option("--channel <channel>", "Channel the chat belongs to", "lark")
  .option("--workspace <path>", "Workspace dir (defaults to configured)")
  .option("--chatName <name>", "Session name (skips looking the chat title up)")
  .option("--ownerNotices <bool>", "true posts cork's notices for the owner (dialogs, errors, autopilot) to the chat")
  .option("--mentionRequired <bool>", "override the channel default for requiring an @mention in a group")
  .action(async (opts) => {
    const { sessionCreate, parseBool } = await import("./commands/session.js");
    try {
      sessionCreate({
        channel: opts.channel,
        chat: opts.chat,
        workspace: opts.workspace,
        chatName: opts.chatName,
        ownerNotices:
          opts.ownerNotices === undefined ? undefined : parseBool("ownerNotices", opts.ownerNotices),
        mentionRequired:
          opts.mentionRequired === undefined ? undefined : parseBool("mentionRequired", opts.mentionRequired),
      });
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }
  });

program
  .command("link")
  .description("Send a chat's messages to another chat's session")
  .requiredOption("--chat <chatId>", "Chat whose messages to send elsewhere (it may have no session yet)")
  .requiredOption("--to <sessionId>", "Session to send them to: an id from `cork session list`, e.g. $CORK_SESSION_KEY")
  .option("--channel <channel>", "Channel the chat belongs to", "lark")
  .action(async (opts) => {
    const { linkCommand } = await import("./commands/link.js");
    process.exit(await linkCommand({ channel: opts.channel, chat: opts.chat, to: opts.to }));
  });

program
  .command("unlink")
  .description("Give a linked chat its own session again (the one it had, if any)")
  .requiredOption("--chat <chatId>", "Linked chat")
  .option("--channel <channel>", "Channel the chat belongs to", "lark")
  .action(async (opts) => {
    const { unlinkCommand } = await import("./commands/link.js");
    process.exit(await unlinkCommand({ channel: opts.channel, chat: opts.chat }));
  });

for (const verb of ["allow", "disallow"] as const) {
  program
    .command(`${verb} <ids...>`)
    .description(
      verb === "allow"
        ? "Let open ids (or * for anyone) talk to the bot in one chat, live without a restart"
        : "Take open ids (or *) back off one chat's allows"
    )
    .requiredOption("--chat <chatId>", "Chat whose allows to change (its own record, even if linked)")
    .option("--channel <channel>", "Channel the chat belongs to", "lark")
    .action(async (ids: string[], opts) => {
      const { allowCommand } = await import("./commands/allow.js");
      process.exit(await allowCommand(verb, { channel: opts.channel, chat: opts.chat, ids }));
    });
}

program
  .command("send")
  .description("Send text or files to a chat as the bot")
  .requiredOption("--chat <chatId>", "Chat id to send to")
  .option("--text <text>", "Message text (Markdown)")
  .option("--files <path...>", "Local files to attach, including images and videos")
  .option("--channel <channel>", "Channel to send through", "lark")
  .option("--at <openId...>", "Open ids to @mention at the head of the message")
  .action(async (opts, command: Command) => {
    const { sendCommand } = await import("./commands/send.js");
    try {
      sendCommand({ channel: opts.channel, chat: opts.chat, text: opts.text, at: opts.at, files: opts.files });
    } catch (error) {
      command.error(`error: ${(error as Error).message}`);
    }
  });

const telegram = program
  .command("telegram")
  .description("Manage the Telegram channel allowlist");

telegram
  .command("allow <userId>")
  .description("Add a Telegram numeric user id to the allowlist")
  .action(async (userId: string) => {
    const { telegramAllow } = await import("./commands/telegram.js");
    await telegramAllow(userId);
  });

telegram
  .command("deny <userId>")
  .description("Remove a Telegram numeric user id from the allowlist")
  .action(async (userId: string) => {
    const { telegramDeny } = await import("./commands/telegram.js");
    await telegramDeny(userId);
  });

program.parse();
