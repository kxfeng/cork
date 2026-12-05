import { input, password } from "@inquirer/prompts";
import { WebClient } from "@slack/web-api";
import type { SlackChannelConfig } from "../../config/schema.js";
import { isSlackUserId } from "./message.js";

export async function runSlackSetup(): Promise<SlackChannelConfig> {
  const botToken = (await password({
    message: "Slack Bot User OAuth Token (xoxb-…):",
    mask: true,
    validate: (value) => value.trim().startsWith("xoxb-") || "Enter a Slack bot token.",
  })).trim();
  const appToken = (await password({
    message: "Slack app-level token with connections:write (xapp-…):",
    mask: true,
    validate: (value) => value.trim().startsWith("xapp-") || "Enter a Slack app-level token.",
  })).trim();

  const client = new WebClient(botToken, { timeout: 15_000, retryConfig: { retries: 0 } });
  const auth = await client.auth.test();
  if (!auth.user_id || !auth.bot_id || !auth.team_id) {
    throw new Error("Slack token did not identify a bot user and workspace.");
  }
  console.log(`Verified Slack bot ${auth.user ?? auth.user_id} in ${auth.team ?? auth.team_id}.`);

  const ownerId = (await input({
    message: "Your Slack member ID (profile menu → Copy member ID):",
    validate: (id) => (isSlackUserId(id.trim()) && id.trim() !== auth.user_id) ||
      "Enter your own Slack member ID starting with U or W.",
  })).trim();
  return { botToken, appToken, owners: [ownerId] };
}
