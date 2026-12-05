import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Dispatcher } from "../src/channels/types.js";
import { SlackChannel } from "../src/channels/slack/index.js";
import { slackMarkdownChunks, type SlackEvent } from "../src/channels/slack/message.js";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  post: vi.fn(),
  permalink: vi.fn(),
  addReaction: vi.fn(),
  removeReaction: vi.fn(),
  conversation: vi.fn(),
  history: vi.fn(),
  members: vi.fn(),
  user: vi.fn(),
  fileInfo: vi.fn(),
  upload: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  socketStart: vi.fn(),
  socketDisconnect: vi.fn(),
}));

vi.mock("@slack/web-api", () => ({
  WebClient: class {
    auth = { test: mocks.auth };
    chat = { postMessage: mocks.post, getPermalink: mocks.permalink };
    reactions = { add: mocks.addReaction, remove: mocks.removeReaction };
    conversations = { info: mocks.conversation, members: mocks.members, history: mocks.history };
    users = { info: mocks.user };
    files = { info: mocks.fileInfo };
    filesUploadV2 = mocks.upload;
  },
}));

vi.mock("@slack/socket-mode", () => ({
  SocketModeClient: class {
    on = mocks.on;
    off = mocks.off;
    start = mocks.socketStart;
    disconnect = mocks.socketDisconnect;
  },
}));

const chat = "CDEVS";
const dm = "DTEST";
const owner = "UOWNER";
const guest = "UGUEST";
const bot = "UCOCO";
const botRecord = "BCOCO";
const ts = "1796406035.374009";
const root = "1796406000.374009";
const posted = "1796406090.825309";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ team_id: "TTEST", user_id: bot, bot_id: botRecord, user: "Coco" });
  mocks.post.mockResolvedValue({ ts: posted });
  mocks.user.mockImplementation(async ({ user }) => ({ user: { real_name: user === owner ? "Owner" : user } }));
  mocks.conversation.mockResolvedValue({ channel: { name: "devs" } });
  mocks.members.mockResolvedValue({ members: [owner, guest] });
  mocks.upload.mockResolvedValue({ files: [{ files: [{ id: "FTEST" }] }] });
});

afterEach(() => vi.unstubAllGlobals());

async function openChannel(options: { mentionRequired?: boolean; allows?: string[]; ackReaction?: string } = {}) {
  const channel = new SlackChannel({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    owners: [owner],
    ackReaction: options.ackReaction ?? "",
  });
  const dispatcher = {
    handleMessage: vi.fn<Dispatcher["handleMessage"]>().mockResolvedValue({ syncReplied: true }),
    getMentionRequired: vi.fn(() => options.mentionRequired ?? true),
    getAllows: vi.fn(() => options.allows ?? []),
    trackPendingReaction: vi.fn(),
    destroyChatSessions: vi.fn(),
  } satisfies Dispatcher;
  await channel.start(dispatcher);
  const listener = mocks.on.mock.calls[0][1];

  async function receive(event: Partial<SlackEvent>, envelope?: { type?: string; teamId?: string }) {
    const ack = vi.fn().mockResolvedValue(undefined);
    listener({
      ack,
      type: envelope?.type ?? "events_api",
      body: {
        team_id: envelope?.teamId ?? "TTEST",
        event: { type: "message", channel: chat, channel_type: "channel", user: owner, ts, ...event },
      },
    });
    await tick();
    expect(ack).toHaveBeenCalledOnce();
    return ack;
  }

  return { channel, dispatcher, receive };
}

describe("Slack Socket Mode channel", () => {
  it("acknowledges events, dispatches DMs, ignores self and duplicates, and disconnects", async () => {
    const { channel, dispatcher, receive } = await openChannel();
    await receive({ text: "hello in channel" });
    await receive({ channel: dm, channel_type: "im", text: "hello" });
    await receive({ channel: dm, channel_type: "im", text: "hello" });
    await receive({ text: "<@UCOCO>", user: bot });
    await receive({ text: "<@UCOCO>" }, { teamId: "TOTHER" });
    await receive({ type: "app_mention", text: "<@UCOCO>" });
    expect(dispatcher.handleMessage).toHaveBeenCalledOnce();
    expect(dispatcher.handleMessage).toHaveBeenCalledWith(channel, expect.objectContaining({
      channel: "slack", chatId: dm, chatType: "p2p", fromOwner: true,
      messageId: `${dm}:${ts}`, text: "hello",
    }));
    await channel.stop();
    expect(mocks.off).toHaveBeenCalledWith("slack_event", mocks.on.mock.calls[0][1]);
    expect(mocks.socketDisconnect).toHaveBeenCalledOnce();
  });

  it("honors mention-off and passes unmentioned channel messages through Socket Mode", async () => {
    const { channel, dispatcher, receive } = await openChannel({ mentionRequired: false });
    const ack = await receive({ text: "a &amp; b" });
    expect(dispatcher.handleMessage).toHaveBeenCalledWith(channel, expect.objectContaining({
      chatId: chat, chatType: "group", chatName: "devs", text: "a & b", mentionsYou: false,
    }));
    expect(ack.mock.invocationCallOrder[0]).toBeLessThan(dispatcher.handleMessage.mock.invocationCallOrder[0]);
  });

  it("strips leading self mentions for commands while preserving mentions in model text", async () => {
    const { channel, dispatcher, receive } = await openChannel();
    await receive({ text: "`<@UCOCO>`" });
    await receive({ ts: root, text: "<@BCOCO> <@UCOCO> /mention-off" });
    expect(dispatcher.handleMessage).toHaveBeenCalledOnce();
    expect(dispatcher.handleMessage).toHaveBeenCalledWith(channel, expect.objectContaining({
      commandText: "/mention-off", text: "<@BCOCO> <@UCOCO> /mention-off", mentionsYou: true,
      mentions: [{ id: botRecord, name: "Coco", self: true }, { id: bot, name: "Coco", self: true }],
    }));
  });

  it("normalizes Slack's bang commands in DMs and mentioned channel messages", async () => {
    const { channel, dispatcher, receive } = await openChannel();
    await receive({ channel: dm, channel_type: "im", text: "!status" });
    await receive({ ts: root, text: "<@UCOCO> !new /tmp/work" });
    expect(dispatcher.handleMessage).toHaveBeenNthCalledWith(1, channel, expect.objectContaining({
      text: "!status", commandText: "/status",
    }));
    expect(dispatcher.handleMessage).toHaveBeenNthCalledWith(2, channel, expect.objectContaining({
      text: "<@UCOCO> !new /tmp/work", commandText: "/new /tmp/work",
    }));
  });

  it("admits a guest only in a channel with an owner present", async () => {
    const { dispatcher, receive } = await openChannel({ allows: [guest] });
    mocks.members
      .mockResolvedValueOnce({ members: [guest], response_metadata: { next_cursor: "next" } })
      .mockResolvedValueOnce({ members: [owner] })
      .mockResolvedValueOnce({ members: [guest] });
    await receive({ text: "<@UCOCO> hello", user: guest, channel: "COTHER" });
    await receive({ user: guest, channel: dm, channel_type: "im", text: "DM" });
    await receive({ text: "<@UCOCO> hello", user: guest, channel: "CUNOWNED" });
    expect(dispatcher.handleMessage).toHaveBeenCalledOnce();
    expect(dispatcher.handleMessage.mock.calls[0][1]).toMatchObject({ chatId: "COTHER", fromOwner: false });
    expect(mocks.members).toHaveBeenCalledWith(expect.objectContaining({ channel: "COTHER", cursor: "next" }));
  });

  it("keeps Slack threads addressable and permits replies on a bot-authored root", async () => {
    mocks.history.mockResolvedValue({ messages: [{ ts: root, user: bot }] });
    const { channel, dispatcher, receive } = await openChannel({ ackReaction: "eyes" });
    dispatcher.handleMessage.mockResolvedValue({ syncReplied: false });
    await receive({ text: "continue", thread_ts: root });
    expect(dispatcher.handleMessage).toHaveBeenCalledWith(channel, expect.objectContaining({
      threadId: root, threadRootId: `${chat}:${root}`,
    }));
    expect(dispatcher.trackPendingReaction).toHaveBeenCalledWith("slack", chat, `${chat}:${ts}`, "eyes", root);
    await channel.removeReaction(chat, `${chat}:${ts}`, "eyes");
    expect(mocks.removeReaction).toHaveBeenCalledWith({ channel: chat, timestamp: ts, name: "eyes" });
  });

  it("adds the acknowledgement and clears it after a synchronous command reply", async () => {
    const { dispatcher, receive } = await openChannel({ ackReaction: "eyes" });
    await receive({ channel: dm, channel_type: "im", text: "!status" });
    const reaction = { channel: dm, timestamp: ts, name: "eyes" };
    expect(mocks.addReaction).toHaveBeenCalledWith(reaction);
    expect(mocks.removeReaction).toHaveBeenCalledWith(reaction);
    expect(dispatcher.trackPendingReaction).not.toHaveBeenCalled();
  });

  it("posts Markdown in the channel, keeping explicit quotes visible outside threads", async () => {
    const { channel } = await openChannel();
    const markdown = "**Hi**\n\n```ts\nconst a = 1;\n```";
    expect(await channel.sendReply(chat, markdown)).toEqual({ messageId: `${chat}:${posted}` });
    expect(mocks.post).toHaveBeenLastCalledWith({
      channel: chat, markdown_text: markdown, unfurl_links: false, unfurl_media: false,
    });
    mocks.permalink.mockResolvedValue({ permalink: "https://example.slack.com/archives/CDEVS/p1796406000374009" });
    await channel.sendReply(chat, "Reply", { replyToMessageId: `${chat}:${root}` });
    expect(mocks.post).toHaveBeenLastCalledWith({
      channel: chat,
      markdown_text: "[↪ Original message](https://example.slack.com/archives/CDEVS/p1796406000374009)\n\nReply",
      unfurl_links: false,
      unfurl_media: false,
    });
    await expect(channel.sendReply("COTHER", "Reply", { replyToMessageId: `${chat}:${root}` })).rejects.toThrow(
      /does not belong/
    );
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("posts threaded replies with clickable mentions and preserves files-only replies", async () => {
    const { channel } = await openChannel();
    const thread = { replyToMessageId: `${chat}:${root}`, replyInThread: true };
    await channel.sendReply(chat, "Hi", { ...thread, atUserIds: [owner, owner] });
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
      channel: chat,
      thread_ts: root,
      blocks: [
        { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
          { type: "user", user_id: owner }, { type: "text", text: " " },
        ] }] },
        { type: "markdown", text: "Hi" },
      ],
    }));
    mocks.fileInfo.mockResolvedValue({ file: { shares: { private: { [chat]: [{ ts: posted }] } } } });
    const result = await channel.sendReply(chat, "", { ...thread, files: ["/tmp/report.txt"] });
    expect(mocks.upload).toHaveBeenCalledWith({
      channel_id: chat, thread_ts: root, file: "/tmp/report.txt", filename: "report.txt",
    });
    expect(result.messageId).toBe(`${chat}:${posted}`);
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it("uploads a local Markdown image, a video and a document to the reply thread", async () => {
    const { channel } = await openChannel();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cork-slack-media-"));
    const image = path.join(dir, "chart.png");
    const video = path.join(dir, "clip.mp4");
    const document = path.join(dir, "report.pdf");
    await fs.writeFile(image, "fixture");
    try {
      mocks.upload.mockResolvedValue({ files: [{ files: [{
        id: "FTEST", shares: { private: { [chat]: [{ ts: posted }] } },
      }] }] });
      const result = await channel.sendReply(chat, `Results\n\n![Chart](<${image}>)`, {
        replyToMessageId: `${chat}:${root}`, replyInThread: true,
        files: [image, video, document],
      });
      expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
        channel: chat, thread_ts: root, markdown_text: "Results",
      }));
      expect(mocks.upload.mock.calls.map(([args]) => args)).toEqual(
        [image, video, document].map((file) => ({
          channel_id: chat, thread_ts: root, file, filename: path.basename(file),
        }))
      );
      expect(result.messageId).toBe(`${chat}:${posted}`);
      expect(mocks.fileInfo).not.toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uploads a standalone screenshot in its thread and propagates upload failures", async () => {
    const { channel } = await openChannel();
    const file = "/tmp/screen.png";
    const opts = { replyToMessageId: `${chat}:${root}`, replyInThread: true };
    expect(await channel.sendImage(chat, file, opts)).toEqual({ messageId: "FTEST" });
    expect(mocks.upload).toHaveBeenCalledWith({
      channel_id: chat, thread_ts: root, file, filename: "screen.png",
    });

    mocks.upload.mockRejectedValueOnce(new Error("Upload failed"));
    await expect(channel.sendImage(chat, file, opts)).rejects.toThrow("Upload failed");
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("renders a public Markdown image between text blocks and ignores code examples", async () => {
    const { channel } = await openChannel();
    await channel.sendReply(chat, "Before\n\n![A chart](https://example.com/chart.png)\n\n`![](https://example.com/example.png)`");
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [
        { type: "markdown", text: "Before\n\n" },
        { type: "image", image_url: "https://example.com/chart.png", alt_text: "A chart" },
        { type: "markdown", text: "\n\n`![](https://example.com/example.png)`" },
      ],
      unfurl_media: false,
    }));
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("preserves the image link when Slack rejects the image block", async () => {
    const { channel } = await openChannel();
    mocks.post.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
    expect(await channel.sendReply(chat, "![Chart](https://example.com/chart.png)")).toEqual({
      messageId: `${chat}:${posted}`,
    });
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({
      markdown_text: expect.stringContaining("https://example.com/chart.png"),
    }));
  });

  it("downloads authorized attachments only from the Slack file host", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("example"));
    vi.stubGlobal("fetch", fetch);
    const { dispatcher, receive } = await openChannel({ mentionRequired: false });
    await receive({ files: [
      { id: "FFILE", name: "note.txt", url_private: "https://files.slack.com/files-pri/FFILE/note.txt" },
      { id: "FOTHER", name: "no.txt", url_private: "https://outside.example/no.txt" },
    ] });
    await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
      headers: { Authorization: "Bearer xoxb-test" }, redirect: "error",
    }));
    const text = dispatcher.handleMessage.mock.calls[0][1].text;
    const file = /\[note\.txt\]\(<(.+)>\)/.exec(text)?.[1];
    expect(file).toBeTruthy();
    try {
      expect(await fs.readFile(file!, "utf8")).toBe("example");
      expect(text).toContain("[Attachment unavailable: no.txt]");
    } finally {
      if (file) {
        await fs.unlink(file);
        await fs.rmdir(path.dirname(file));
      }
    }
  });
});

it("continues long Markdown code blocks across Slack message limits", () => {
  const text = "```ts\n" + "const value = true;\n".repeat(1000) + "```";
  const chunks = slackMarkdownChunks(text);
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(12_000);
    expect(chunk.startsWith("```ts\n")).toBe(true);
    expect(chunk.endsWith("\n```")).toBe(true);
  }
});
