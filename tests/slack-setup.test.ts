import { beforeEach, expect, it, vi } from "vitest";
import { runSlackSetup } from "../src/channels/slack/setup.js";

const mocks = vi.hoisted(() => ({
  input: vi.fn(),
  password: vi.fn(),
  authTest: vi.fn(),
}));

vi.mock("@inquirer/prompts", () => ({
  input: mocks.input,
  password: mocks.password,
}));

vi.mock("@slack/web-api", () => ({
  WebClient: class {
    auth = { test: mocks.authTest };
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.password.mockResolvedValueOnce(" xoxb-test ").mockResolvedValueOnce(" xapp-test ");
});

it("prompts for both tokens and uses the entered member ID as the Slack owner", async () => {
  mocks.authTest.mockResolvedValue({ user_id: "UBOT1", bot_id: "BTEST1", team_id: "TTEAM1" });
  mocks.input.mockResolvedValue(" UOWNER1 ");

  await expect(runSlackSetup()).resolves.toEqual({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    owners: ["UOWNER1"],
  });
  expect(mocks.password).toHaveBeenCalledTimes(2);
  expect(mocks.password).toHaveBeenNthCalledWith(1, expect.objectContaining({
    message: expect.stringContaining("xoxb-"),
    mask: true,
  }));
  expect(mocks.password).toHaveBeenNthCalledWith(2, expect.objectContaining({
    message: expect.stringContaining("xapp-"),
    mask: true,
  }));
  expect(mocks.input).toHaveBeenCalledOnce();
  const { validate } = mocks.input.mock.calls[0][0];
  expect(validate(" UOWNER1 ")).toBe(true);
  expect(validate("UBOT1")).toMatch(/your own Slack member ID/);
});

it("stops setup when the token does not identify a workspace bot", async () => {
  mocks.authTest.mockResolvedValue({ user_id: "UOWNER1", team_id: "TTEAM1" });

  await expect(runSlackSetup()).rejects.toThrow("Slack token did not identify a bot user and workspace.");
  expect(mocks.input).not.toHaveBeenCalled();
});
