import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebClient } from "@slack/web-api";

// Drives the real Bolt app from bolt-app.ts with slash-command payloads, so the
// registered command name is checked against what Slack actually sends.
// bolt-app.ts transitively imports env.ts (eager validation), so required env
// vars are set before the dynamic import below.

const REQUIRED_ENV_VARS: Record<string, string> = {
  ANTHROPIC_API_KEY: "sk-ant-test",
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_SIGNING_SECRET: "signing-secret",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  GOOGLE_REFRESH_TOKEN: "refresh-token",
  GDRIVE_TEMPLATE_ID: "template-doc-id",
  GDRIVE_ROOT_FOLDER_ID: "root-folder-id",
  GSHEETS_TEMPLATE_ID: "template-sheet-id",
  PINECONE_API_KEY: "pinecone-key",
  VOYAGE_API_KEY: "voyage-key",
};

for (const [k, v] of Object.entries(REQUIRED_ENV_VARS)) {
  if (!process.env[k]) process.env[k] = v;
}

// Bolt verifies the bot token with auth.test when the App is constructed; answer
// it locally so no request leaves the process.
mock.method(WebClient.prototype, "apiCall", async (method: string) => {
  if (method === "auth.test") {
    return { ok: true, user_id: "U_BOT", bot_id: "B_BOT", team_id: "T1" };
  }
  throw new Error(`unexpected Slack API call in test: ${method}`);
});

const { createSlackApp, resolveEstimateCommand, DEFAULT_ESTIMATE_COMMAND } = await import("./bolt-app.js");
const { env } = await import("../lib/env.js");

// Captures what the handler sends to the slash command's response_url.
const responses: Array<{ text?: string; response_type?: string }> = [];
const responseServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    responses.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
let responseUrl = "";

before(async () => {
  await new Promise<void>((resolve) => responseServer.listen(0, "127.0.0.1", resolve));
  responseUrl = `http://127.0.0.1:${(responseServer.address() as AddressInfo).port}/respond`;
});

after(() => {
  responseServer.close();
});

async function sendSlashCommand(
  app: ReturnType<typeof createSlackApp>["app"],
  command: string,
  text: string,
): Promise<boolean> {
  let acknowledged = false;
  await app.processEvent({
    body: {
      command,
      text,
      team_id: "T1",
      channel_id: "C1",
      user_id: "U_HUMAN",
      response_url: responseUrl,
      trigger_id: "trigger",
    },
    ack: async () => {
      acknowledged = true;
    },
  });
  return acknowledged;
}

describe("resolveEstimateCommand()", () => {
  it("defaults to the documented /estimate", () => {
    assert.equal(DEFAULT_ESTIMATE_COMMAND, "/estimate");
    assert.equal(resolveEstimateCommand(undefined), "/estimate");
  });

  it("treats empty and whitespace-only values as unset", () => {
    assert.equal(resolveEstimateCommand(""), "/estimate");
    assert.equal(resolveEstimateCommand("   "), "/estimate");
  });

  it("uses a configured name as-is", () => {
    assert.equal(resolveEstimateCommand("/estimate-staging"), "/estimate-staging");
  });

  it("adds the leading slash when it is omitted", () => {
    assert.equal(resolveEstimateCommand("estimate-staging"), "/estimate-staging");
    assert.equal(resolveEstimateCommand("  /estimate-staging  "), "/estimate-staging");
  });
});

describe("slash command routing", () => {
  it("acknowledges the documented /estimate command by default", async () => {
    const previous = env.SLACK_ESTIMATE_COMMAND;
    env.SLACK_ESTIMATE_COMMAND = undefined;
    try {
      const { app } = createSlackApp();
      responses.length = 0;

      assert.equal(await sendSlashCommand(app, "/estimate", "too short"), true);
      assert.equal(responses.length, 1);
      assert.equal(responses[0].response_type, "ephemeral");
      assert.match(responses[0].text ?? "", /Usage: `\/estimate <project description>`/);
    } finally {
      env.SLACK_ESTIMATE_COMMAND = previous;
    }
  });

  it("does not answer commands it was not configured for", async () => {
    const previous = env.SLACK_ESTIMATE_COMMAND;
    env.SLACK_ESTIMATE_COMMAND = undefined;
    try {
      const { app } = createSlackApp();
      responses.length = 0;

      assert.equal(await sendSlashCommand(app, "/something-else", "too short"), false);
      assert.equal(responses.length, 0);
    } finally {
      env.SLACK_ESTIMATE_COMMAND = previous;
    }
  });

  it("listens on SLACK_ESTIMATE_COMMAND instead when it is set", async () => {
    const previous = env.SLACK_ESTIMATE_COMMAND;
    env.SLACK_ESTIMATE_COMMAND = "/estimate-staging";
    try {
      const { app } = createSlackApp();
      responses.length = 0;

      assert.equal(await sendSlashCommand(app, "/estimate-staging", "too short"), true);
      assert.match(responses[0]?.text ?? "", /Usage: `\/estimate-staging <project description>`/);

      responses.length = 0;
      assert.equal(await sendSlashCommand(app, "/estimate", "too short"), false);
      assert.equal(responses.length, 0);
    } finally {
      env.SLACK_ESTIMATE_COMMAND = previous;
    }
  });
});
