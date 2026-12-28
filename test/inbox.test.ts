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

const mistake: CoachEvent = {
  text: "played Qxf7",
  meta: { event: "move", move: "Qxf7", quality: "blunder", waiting: "mistake" },
  notify: true,
  line: { title: "Why Qxf7 doesn't work", startFen: "", plies: [], result: "" },
};
const takeback: CoachEvent = { text: "took back Qxf7", meta: { event: "takeback" }, notify: true };

test("a mistake taken back before the comment arrives is still explained, once", async () => {
  const { sent, inbox, play } = setup();
  await inbox.run(async () => mistake);
  await inbox.run(async () => takeback);
  assert.deepEqual(await inbox.comment(), {
    show: true,
    moved: true,
    takenBack: { move: "Qxf7", line: mistake.line },
  });
  assert.deepEqual(sent, ["played Qxf7"], "no second comment for the take back");
  await play("Nf3");
  assert.deepEqual(sent, ["played Qxf7", "played Nf3"], "the coach is free again");
});

test("once they've played another move, the old mistake isn't explained", async () => {
  const { inbox, play } = setup();
  await inbox.run(async () => mistake);
  await inbox.run(async () => takeback);
  await play("Nf3");
  const v = await inbox.comment();
  assert.ok(!v.show);
  assert.match(v.latest, /takeback.*\n\nplayed Nf3$/);
});

test("every event carries its rules, including one handed over in place of a comment", async () => {
  const sent: string[] = [];
  const inbox = new CoachInbox(
    async (text) => void sent.push(text),
    (meta) => `rules for ${meta.move}`,
  );
  await inbox.run(async () => move("e4"));
  await inbox.run(async () => move("Nf3"));
  const v = await inbox.comment();
  assert.deepEqual(sent, ["played e4\n\nrules for e4"]);
  assert.ok(!v.show);
  assert.match(v.latest, /played Nf3\n\nrules for Nf3$/);
});
