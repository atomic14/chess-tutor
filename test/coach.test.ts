import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { describeThreat } from "../src/analysis.js";
import { OpeningBook } from "../src/openings.js";
import { Tutor } from "../src/tutor.js";

process.env.CHESS_TUTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "chess-tutor-test-"));
const tutor = await Tutor.create(new OpeningBook());
after(() => tutor.engine?.quit());
beforeEach(() => tutor.updateSettings({ coachMode: "turn", level: 3 }));

const BLUNDER_FEN = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 2 3"; // Qxf7+?? loses the queen

test("events on the student's turn carry checked options and failing captures", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  const ev = await tutor.playerMove("a2", "a3");
  if (tutor.game.waiting) await tutor.continue();
  assert.match((await tutor.currentOptions()) ?? "", /^Options for the student now/);
  if (!ev.meta.waiting) assert.match(ev.text, /Options for the student now/);
  await tutor.newGame("w", BLUNDER_FEN);
  const text = (await tutor.currentOptions()) ?? "";
  assert.match(text, /\n5\. /, "five candidates");
  assert.match(text, /clearly worse:\n- Qxf7\+ .*line: Qxf7\+ Kxf7/);
});

test("no options in the opening book, where the book moves are given", async () => {
  await tutor.newGame("w");
  assert.equal(await tutor.currentOptions(), null);
});

test("after a mistake the board can show what it allows and a better move", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  await tutor.playerMove("f3", "f7");
  const w = tutor.game.snapshot().waiting;
  assert.equal(w?.allows?.plies[0].san, "Kxf7");
  assert.equal(w?.allows?.startFen, tutor.game.fen);
  assert.equal(w?.better?.startFen, BLUNDER_FEN, "the better move starts from before the mistake");
  assert.notEqual(w?.better?.plies[0].san, "Qxf7+");
});

test("hints get more specific with each bad try and each request", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  assert.match((await tutor.playerMove("f3", "f7")).text, /Hint step 1 of 3/);
  assert.match((await tutor.takeback()).text, /Bad tries so far in this position: 1\. Hint step 1/);
  assert.match((await tutor.playerMove("f3", "f7")).text, /bad try number 2 .*\n?.*Hint step 2 of 3/);
  await tutor.takeback();
  assert.match(await tutor.hint(), /Hint step 3 of 3/);
  await tutor.newGame("w", BLUNDER_FEN);
  assert.match(await tutor.hint(), /Hint step 1 of 3/, "a new game starts afresh");
  assert.match(await tutor.hint(), /Hint step 2 of 3/);
});

test("best-move mode: the board names the best move itself and the coach isn't woken", async () => {
  tutor.updateSettings({ coachMode: "best" });
  await tutor.newGame("w");
  const ev = await tutor.playerMove("e2", "e4");
  assert.equal(ev.notify, false);
  assert.equal(tutor.game.plyCount, 2, "the opponent replied");
  assert.match(tutor.game.coach.at(-1)?.text ?? "", /e4 is a book move/);
  await tutor.newGame("w", BLUNDER_FEN);
  assert.ok((await tutor.playerMove("f3", "f7")).notify, "mistakes still go to the coach");
  assert.equal(tutor.game.waiting?.reason, "mistake");
});

test("exploring judges a move and answers it without touching the game", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  const version = tutor.game.version;
  const bad = await tutor.explore(BLUNDER_FEN, { from: "f3", to: "f7" });
  assert.deepEqual(
    bad.plies.map((p) => p.san),
    ["Qxf7+", "Kxf7"],
  );
  assert.equal(bad.quality, "blunder");
  assert.match(bad.line.result ?? "", /You lose \d+ points/);
  const best = await tutor.explore(BLUNDER_FEN);
  assert.equal(best.quality, "best");
  assert.equal(tutor.game.fen, BLUNDER_FEN);
  assert.equal(tutor.game.version, version);
  await assert.rejects(tutor.explore(BLUNDER_FEN, { from: "f3", to: "a8" }), /isn't legal/);
  await assert.rejects(tutor.explore("not a position"));
});

test("exploring: a move that ends the game has no answer", async () => {
  const r = await tutor.explore("k7/8/1K6/8/8/8/8/2Q5 w - - 0 1", { from: "c1", to: "c8" });
  assert.equal(r.plies.length, 1);
  assert.equal(r.line.result, "You deliver checkmate");
});

test("the review counts mistakes that were taken back and gives lines to show", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  await tutor.playerMove("f3", "f7");
  await tutor.takeback();
  await tutor.playerMove("f1", "c4");
  const text = tutor.reviewGame();
  assert.match(text, /also made 1 mistakes? that they took back/);
  assert.match(text, /Lines to show, from ply 0: played Qxf7\+ Kxf7/);
});

test("no 'threat' worth hundreds of pawns when the student has a forced mate", async () => {
  await tutor.newGame("w", "7k/8/5K2/8/8/8/r7/6Q1 w - - 0 1");
  assert.match(describeThreat(await tutor.threat()), /no serious threat/);
});

test("trying moves in What if? tells the coach the student wasn't sure, once", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "mistakes" });
  await tutor.explore(BLUNDER_FEN, { from: "f3", to: "f7" });
  await tutor.explore(BLUNDER_FEN, { from: "f1", to: "c4" });
  await tutor.explore("4k3/8/8/8/8/8/4P3/4K3 w - - 0 1", { from: "e2", to: "e4" }); // not the game's position
  assert.match(await tutor.hint(), /isn't sure what to play: in What if\? they have tried Qxf7\+ \(blunder: .*Bc4/);
  const ev = await tutor.playerMove("f1", "c4");
  assert.equal(ev.meta.unsure, "yes");
  assert.ok(ev.notify, "worth a comment even when the coach only speaks up for mistakes");
  assert.match(ev.text, /wasn't sure what to play here. Before Bc4 they used What if\? and tried Qxf7\+/);
  assert.doesNotMatch(ev.text, /tried [^.]*e4/);
  assert.match(tutor.reviewGame(), /used What if\? before choosing:\n- 3\.Bc4: tried Qxf7\+/);
  const saved = tutor.profile.recent(1).unsure;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].fen, BLUNDER_FEN);
  await tutor.takeback();
  assert.equal((await tutor.playerMove("f1", "c4")).meta.unsure, undefined, "not repeated after a take back");
  await tutor.newGame("w", BLUNDER_FEN);
  assert.equal(tutor.triesSoFar(), null);
});

test("exploring after a mistake counts for the position before it, and a revealed move is reported as shown", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "turn" });
  assert.equal((await tutor.playerMove("f3", "f7")).meta.unsure, undefined);
  const best = await tutor.explore(BLUNDER_FEN);
  await tutor.takeback();
  const { from, to } = best.plies[0];
  const ev = await tutor.playerMove(from, to);
  assert.equal(ev.meta.unsure, "yes");
  assert.match(ev.text, /pressed Reveal best, which showed/);
});

test("the student's questions are kept in order with the coach's messages", async () => {
  await tutor.newGame("w");
  const g = tutor.game;
  g.say("Welcome");
  g.ask("Why e4?");
  g.say("It takes the centre");
  const { coach, questions } = g.snapshot();
  assert.deepEqual(
    questions.map((q) => q.text),
    ["Why e4?"],
  );
  assert.equal(questions[0].afterCoachId, coach[0].id);
  assert.ok(coach[1].id > questions[0].afterCoachId, "the answer comes after the question");
  await tutor.newGame("w");
  assert.equal(g.snapshot().questions.length, 0);
});
