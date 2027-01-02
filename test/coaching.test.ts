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
  assert.match(instructions, /at most 25 words/);
  assert.match(instructions, /correct it with another coach_say, never only in the terminal/);
  assert.ok(instructions.length <= HOST_TEXT_LIMIT, `instructions are ${instructions.length} characters`);
  for (const t of (await client.listTools()).tools)
    assert.ok((t.description ?? "").length <= HOST_TEXT_LIMIT, `${t.name}: ${t.description?.length} characters`);
});

test("each event's rules fit the event", () => {
  const guide = (meta: Record<string, string>, over = false) => replyGuide(meta, { over, mode: "turn" });
  assert.match(guide({ event: "move" }), /at most 25 words.*attach it with lines/);
  assert.match(guide({ event: "move", waiting: "mistake" }), /at most 25 words.*don't tell them to take it back/);
  assert.match(guide({ event: "move" }, true), /review_game.*using its ply/);
  assert.match(
    guide({ event: "question" }, true),
    /answer the question/,
    "a question after the game is still a question",
  );
  assert.match(guide({ event: "move", plan: "needed" }), /at most 40 words.*coach_say's plan/);
  assert.match(guide({ event: "move", unsure: "yes" }), /weren't sure here/);
  assert.match(guide({ event: "new_game" }), /once per turn/);
  assert.match(guide({ event: "takeback" }), /Wrong answers to rule out/, "a question mustn't lead into a mistake");
  assert.doesNotMatch(guide({ event: "game_over" }, true), /Wrong answers/);
  assert.match(guide({ event: "question" }, true), /call new_game at once/);
});

test("let me think first: no questions or hints on calm turns, but danger and mistakes still get them", () => {
  const guide = (meta: Record<string, string>) => replyGuide(meta, { over: false, mode: "turn", thinkFirst: true });
  assert.match(guide({ event: "move", calm: "yes" }), /don't hint at the next move/);
  assert.match(guide({ event: "move", calm: "yes", plan: "needed" }), /don't hint.*coach_say's plan/);
  assert.match(guide({ event: "move" }), /ask a question/);
  assert.match(guide({ event: "move", waiting: "mistake" }), /what's wrong with the move/);
  assert.match(replyGuide({ event: "move", calm: "yes" }, { over: false, mode: "turn" }), /ask a question/, "off");
});

test("a plan only changes when one is due or the student asks", async () => {
  const say = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "coach_say", arguments: { message: "Hello.", ...args } })) as {
      content: { text: string }[];
    };
  const plan = async () =>
    ((await client.callTool({ name: "get_state", arguments: {} })).structuredContent as { plan: string | null }).plan;
  await client.callTool({ name: "new_game", arguments: { color: "white" } });
  await client.callTool({ name: "ui_move", arguments: { from: "e2", to: "e4" } }); // sends the coach an event
  assert.match((await say({ plan: "Castle" })).content[0].text, /no plan was set/);
  assert.equal(await plan(), null);
  await say({ plan: "Attack the king" }); // the event is answered, so this is a conversation
  assert.equal(await plan(), "Attack the king");
  await client.callTool({ name: "ui_move", arguments: { from: "d2", to: "d4" } });
  assert.match((await say({ plan: "Castle" })).content[0].text, /stays "Attack the king"/);
  assert.equal(await plan(), "Attack the king");
});
