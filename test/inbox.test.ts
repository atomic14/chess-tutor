import assert from "node:assert/strict";
import { test } from "node:test";
import { COACH_BUSY_MS, CoachInbox } from "../src/inbox.js";
import type { CoachEvent } from "../src/tutor.js";

const move = (san: string, notify = true): CoachEvent => ({
  text: `played ${san}`,
  meta: { event: "move", move: san, quality: "good" },
  notify,
});

function setup() {
  const sent: string[] = [];
  const inbox = new CoachInbox(async (text) => void sent.push(text));
  return { sent, inbox, play: (san: string, notify = true) => inbox.run(async () => move(san, notify)) };
}

test("at normal speed every event is sent and every comment shown", async () => {
  const { sent, inbox, play } = setup();
  await play("e4");
  assert.deepEqual(await inbox.comment(), { show: true, moved: false });
  await play("Nf3");
  assert.deepEqual(sent, ["played e4", "played Nf3"]);
});

test("quick moves: the outdated comment is swapped for the newest event only", async () => {
  const { sent, inbox, play } = setup();
  for (const san of ["e4", "Nf3", "Bb5", "O-O"]) await play(san);
  assert.deepEqual(sent, ["played e4"]);
  const v = await inbox.comment();
  assert.ok(!v.show);
  assert.match(v.latest, /move Nf3 \(good\); move Bb5 \(good\)/);
  assert.match(v.latest, /played O-O$/);
  assert.deepEqual(await inbox.comment(), { show: true, moved: false });
  assert.equal(sent.length, 1, "not sent a second time");
});

test("a comment arriving while a move is being processed is outdated too", async () => {
  const { inbox, play } = setup();
  await play("e4");
  let finish = (_: CoachEvent) => {};
  const moving = inbox.run(() => new Promise((r) => (finish = r)));
  const verdict = inbox.comment();
  finish(move("Nf3"));
  await moving;
  assert.equal((await verdict).show, false);
});

test("a failed move doesn't block the coach", async () => {
  const { inbox, play } = setup();
  await play("e4");
  await assert.rejects(inbox.run(() => Promise.reject(new Error("Illegal move"))));
  assert.equal((await inbox.comment()).show, true);
});

test("an answer to a question is shown even if the student has moved, then the move is sent", async () => {
  const { sent, inbox, play } = setup();
  await inbox.question("why?");
  await play("e4");
  assert.deepEqual(await inbox.comment(), { show: true, moved: true });
  assert.deepEqual(sent, ["why?", "played e4"]);
});

test("a move not worth a comment drops anything held", async () => {
  const { inbox, play } = setup();
  await play("e4");
  await play("Nf3");
  await play("Bb5", false);
  assert.equal((await inbox.comment()).show, true);
});

test("if the coach never comments, the newest event is sent after a while", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sent, play } = setup();
  await play("e4");
  await play("Nf3");
  t.mock.timers.tick(COACH_BUSY_MS);
  assert.deepEqual(sent, ["played e4", "played Nf3"]);
});
