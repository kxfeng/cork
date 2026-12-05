import { input } from "@inquirer/prompts";
import { loadRawConfig, saveConfig } from "../config/loader.js";
import { runLarkSetup } from "../channels/lark/setup.js";
import { runSlackSetup } from "../channels/slack/setup.js";
import { runTelegramSetup } from "../channels/telegram/setup.js";

export async function setupCommand(channelName?: string): Promise<void> {
  const config = loadRawConfig();

  // First run: prompt for global settings if not configured
  if (!config.defaultWorkspace || config.defaultWorkspace === "~/Workspace") {
    const workspace = await input({
      message: "默认工作区路径 Default workspace path:",
      default: "~/Workspace",
    });
    config.defaultWorkspace = workspace;
  }

  if (!channelName || channelName === "lark") {
    console.log("\n--- Lark/Feishu Channel Setup ---\n");
    const larkConfig = await runLarkSetup();
    const { defaultMentionRequired, threadSessions } = config.channels?.lark ?? {};
    if (defaultMentionRequired !== undefined) larkConfig.defaultMentionRequired = defaultMentionRequired;
    if (threadSessions !== undefined) larkConfig.threadSessions = threadSessions;
    config.channels = { ...config.channels, lark: larkConfig };
  } else if (channelName === "telegram") {
    console.log("\n--- Telegram Channel Setup ---\n");
    const telegramConfig = await runTelegramSetup();
    config.channels = { ...config.channels, telegram: telegramConfig };
  } else if (channelName === "slack") {
    console.log("\n--- Slack Channel Setup ---\n");
    const slackConfig = await runSlackSetup();
    config.channels = { ...config.channels, slack: { ...config.channels?.slack, ...slackConfig } };
  } else {
    console.log(`Channel "${channelName}" is not supported yet.`);
    return;
  }

  saveConfig(config);
  console.log(`\n✓ Configuration saved to ~/.cork/config.json`);
  console.log(`\nRun "cork start" to start the daemon in the background.`);
}
