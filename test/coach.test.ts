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

test("the coach is told which wrong answers its question could lead to", async () => {
  // From a real game: Rh5 is best, and asking for a more dangerous square on the row led to Rf5+, losing the rook.
  await tutor.newGame("w", "2bb4/1p3k2/3P4/pPN1R3/6P1/P4PKP/2r5/8 w - - 6 45");
  const text = (await tutor.currentOptions()) ?? "";
  const wrong = /Wrong answers to rule out .*: (.*)\.$/m.exec(text)?.[1] ?? "";
  assert.match(wrong, /Rf5\+ \([^)]*a check[^)]*fails to Bxf5/);
  assert.ok(wrong.split("; ").length <= 12);
  assert.ok(!wrong.includes(`${/^1\. (\S+)/m.exec(text)![1]} (`), "the best move isn't a wrong answer");
});

test("in the opening book only the bad moves are listed, as the book moves are given elsewhere", async () => {
  // Ruy Lopez after 3...a6
  await tutor.newGame("w", "r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4");
  const text = (await tutor.currentOptions()) ?? "";
  assert.match(text, /^Moves outside the book, from a quick check:\n- Clearly worse: /);
  assert.doesNotMatch(text, /Ba4/);
  assert.match(text, /Bxa6 \(/);
});

test("clues give the best move away a step at a time, and a move found from one isn't a revealed one", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  const what = await tutor.clue(BLUNDER_FEN, 1);
  const which = await tutor.clue(BLUNDER_FEN, 2);
  assert.equal(what.square, null);
  assert.doesNotMatch(what.text, /knight|bishop|rook|queen|pawn|[a-h][1-8]/, "no piece or square in the first clue");
  assert.ok(which.square && which.text.includes(which.square));
  assert.match(tutor.triesSoFar() ?? "", /asked for clues, up to which piece to move/);
  const shown = await tutor.explore(BLUNDER_FEN);
  assert.equal(shown.plies[0].from, which.square, "Reveal best shows the move the clues were about");
  await tutor.newGame("w", BLUNDER_FEN);
  await tutor.clue(BLUNDER_FEN, 1);
  const { from, to } = shown.plies[0];
  const ev = await tutor.playerMove(from, to);
  assert.match(ev.text, /used What if\? and asked for a clue about what to look for\./);
  assert.equal(tutor.profile.recent(1).unsure[0].revealed, false);
  assert.match((await tutor.clue("k7/8/1K6/8/8/8/8/2Q5 w - - 0 1", 1)).text, /forced checkmate/);
});

test("a draw is agreed in a level game that has been played out, and declined otherwise", async () => {
  await tutor.newGame("w");
  assert.equal(await tutor.offerDraw(), null, "too early");
  assert.equal(tutor.game.isGameOver, false);
  await tutor.newGame("w", "4k3/8/8/8/8/8/r7/4K3 w - - 0 50");
  assert.equal(await tutor.offerDraw(), null, "the opponent is winning");
  await tutor.newGame("w", "8/8/3bk3/p1p1p1p1/P1P1P1P1/3BK3/8/8 w - - 0 50");
  const ev = await tutor.offerDraw();
  assert.equal(ev?.meta.event, "game_over");
  assert.ok(ev?.notify);
  const s = tutor.game.snapshot();
  assert.deepEqual([s.gameOver, s.result, s.status], [true, "½-½", "Draw agreed."]);
  assert.deepEqual(s.legalMoves, {});
  assert.equal(tutor.profile.recent(1).games[0].result, "drawn");
  await assert.rejects(tutor.playerMove("e3", "e2"), /game is over/);
  await assert.rejects(tutor.resign(), /already over/);
});

test("resigning loses the game, and a new game or taking back carries on", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  await tutor.playerMove("f3", "f7"); // the opponent is waiting
  await tutor.resign();
  let s = tutor.game.snapshot();
  assert.deepEqual([s.gameOver, s.result, s.waiting], [true, "0-1", null]);
  assert.match(s.status, /You resigned\. Black wins\./);
  assert.equal(tutor.profile.recent(1).games[0].result, "lost");
  assert.match(tutor.reviewGame(), /resigned/);
  await tutor.takeback();
  assert.equal(tutor.game.isPlayersTurn, true);
  await tutor.resign();
  await tutor.newGame("b");
  s = tutor.game.snapshot();
  assert.deepEqual([s.gameOver, s.result], [false, null]);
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
  assert.match(tutor.reviewGame(), /First ideas in What if\?: .* sound 0 of 1 times this game/);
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

test("a turn is calm only when nothing of the student's is in danger", async () => {
  await tutor.newGame("w");
  assert.equal((await tutor.playerMove("e2", "e4")).meta.calm, "yes");
  // Black's queen checks or takes something whatever White does here, so it's never calm.
  await tutor.newGame("w", "4k3/8/8/8/3q4/8/P7/R3K3 w - - 0 1");
  assert.equal((await tutor.playerMove("a2", "a3")).meta.calm, undefined);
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
