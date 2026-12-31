import assert from "node:assert/strict";
import path from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { HOST_TEXT_LIMIT, replyGuide } from "../src/coaching.js";

const client = new Client({ name: "test", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.resolve("src/server.ts")],
    env: { ...(process.env as Record<string, string>), CHESS_TUTOR_PORT: "0" },
    stderr: "ignore",
  }),
);
after(() => client.close());

test("the instructions and tool descriptions fit what Claude Code passes on", async () => {
  const instructions = client.getInstructions() ?? "";
  assert.match(instructions, /at most 40 words/);
  assert.match(instructions, /correct it with another coach_say, never only in the terminal/);
  assert.ok(instructions.length <= HOST_TEXT_LIMIT, `instructions are ${instructions.length} characters`);
  for (const t of (await client.listTools()).tools)
    assert.ok((t.description ?? "").length <= HOST_TEXT_LIMIT, `${t.name}: ${t.description?.length} characters`);
});

test("each event's rules fit the event", () => {
  const guide = (meta: Record<string, string>, over = false) => replyGuide(meta, { over, mode: "turn" });
  assert.match(guide({ event: "move" }), /at most 40 words.*attach it with lines/);
  assert.match(guide({ event: "move", waiting: "mistake" }), /at most 40 words.*don't tell them to take it back/);
  assert.match(guide({ event: "move" }, true), /review_game.*using its ply/);
  assert.match(
    guide({ event: "question" }, true),
    /answer the question/,
    "a question after the game is still a question",
  );
  assert.match(guide({ event: "move", plan: "needed" }), /at most 60 words.*coach_say's plan/);
  assert.match(guide({ event: "move", unsure: "yes" }), /weren't sure here/);
  assert.match(guide({ event: "new_game" }), /once per turn/);
  assert.match(guide({ event: "takeback" }), /Wrong answers to rule out/, "a question mustn't lead into a mistake");
  assert.doesNotMatch(guide({ event: "game_over" }, true), /Wrong answers/);
  assert.match(guide({ event: "question" }, true), /call new_game at once/);
});
