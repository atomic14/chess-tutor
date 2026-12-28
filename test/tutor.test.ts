import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Chess } from "chess.js";
import { loosePieces } from "../src/analysis.js";
import { type Analysis, chooseMove, levelInfo } from "../src/engine.js";
import { OpeningBook } from "../src/openings.js";
import { Tutor } from "../src/tutor.js";

// Keep the student profile out of the real home directory.
process.env.CHESS_TUTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "chess-tutor-test-"));

const book = new OpeningBook();
const tutor = await Tutor.create(book);
after(() => tutor.engine?.quit());

test("stockfish is available", () => assert.ok(tutor.engine, "install stockfish: brew install stockfish"));

test("loose pieces: undefended and attacked-by-cheaper", () => {
  // White knight on e5 attacked by the d6 pawn (cheaper), Black bishop on b4 undefended and attacked by a3 pawn
  const fen = "4k3/8/3p4/4N3/1b1P4/P7/8/4K3 w - - 0 1"; // d4 pawn defends e5
  const loose = loosePieces(fen);
  assert.ok(loose.some((p) => p.square === "e5" && p.reason === "attacked by a cheaper piece"));
  assert.ok(loose.some((p) => p.square === "b4" && p.reason === "undefended"));
});

test("a book opening is reviewed as book and the engine replies", async () => {
  await tutor.newGame("w");
  const ev = await tutor.playerMove("e2", "e4");
  assert.equal(tutor.game.review?.classification, "book");
  assert.equal(tutor.game.snapshot().history.length, 2);
  assert.match(ev.text, /Engine replied/);
});

test("hanging the queen is a blunder and is flagged", async () => {
  // 1.e4 e5 2.Qh5 Nc6 3.Bc4 then Black blunders... instead: White plays Qg4?? into d7 bishop's diagonal
  await tutor.newGame("w", "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 2 3");
  tutor.updateSettings({ coachMode: "mistakes" });
  const ev = await tutor.playerMove("f3", "f7"); // Qxf7+?? Kxf7 loses the queen
  assert.equal(tutor.game.review?.classification, "blunder");
  assert.ok(ev.notify, "mistakes mode should notify on a blunder");
  assert.match(ev.text, /BLUNDER/);
  assert.equal(tutor.game.waiting?.reason, "mistake", "the opponent waits so the coach can explain");
  assert.doesNotMatch(ev.text, /Engine replied/);
});

const BLUNDER_FEN = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 2 3"; // Qxf7+?? loses the queen

test("step-by-step mode: the coach comments on each move, the opponent waits for Continue", async () => {
  await tutor.newGame("w");
  tutor.updateSettings({ coachMode: "step" });
  const mine = await tutor.playerMove("e2", "e4");
  assert.equal(tutor.game.snapshot().history.length, 1, "the engine hasn't replied yet");
  assert.equal(tutor.game.waiting?.reason, "step");
  assert.ok(mine.notify);
  assert.equal(mine.meta.waiting, "step");

  const theirs = await tutor.continue();
  assert.equal(tutor.game.snapshot().history.length, 2);
  assert.equal(tutor.game.waiting, null);
  assert.equal(theirs.meta.event, "opponent_move");
  assert.ok(theirs.notify, "step mode comments on the opponent's move too");
  assert.ok(tutor.game.isPlayersTurn);
  tutor.updateSettings({ coachMode: "turn" });
});

test("once-per-turn mode: good moves get an immediate reply, mistakes make the opponent wait", async () => {
  await tutor.newGame("w");
  tutor.updateSettings({ coachMode: "turn" });
  await tutor.playerMove("e2", "e4");
  assert.equal(tutor.game.snapshot().history.length, 2);
  assert.equal(tutor.game.waiting, null);

  await tutor.newGame("w", BLUNDER_FEN);
  const ev = await tutor.playerMove("f3", "f7");
  assert.equal(tutor.game.waiting?.reason, "mistake");
  assert.equal(ev.meta.waiting, "mistake");
  assert.equal(tutor.game.snapshot().history.length, 1);
});

test("taking back while the opponent waits undoes just the student's move", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "turn" });
  await tutor.playerMove("f3", "f7");
  await tutor.takeback();
  assert.equal(tutor.game.snapshot().history.length, 0);
  assert.equal(tutor.game.waiting, null);
  assert.ok(tutor.game.isPlayersTurn);
  await assert.rejects(tutor.continue(), /isn't waiting/);
});

test("ask mode: the opponent never waits", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "ask" });
  await tutor.playerMove("f3", "f7");
  assert.equal(tutor.game.waiting, null);
  assert.equal(tutor.game.snapshot().history.length, 2);
  tutor.updateSettings({ coachMode: "turn" });
});

test("takeback returns to the student's turn", async () => {
  await tutor.newGame("w");
  await tutor.playerMove("d2", "d4");
  await tutor.takeback();
  assert.equal(tutor.game.snapshot().history.length, 0);
  assert.ok(tutor.game.isPlayersTurn);
});

test("playing black: engine opens, takeback before moving lets it replay", async () => {
  await tutor.newGame("b");
  assert.equal(tutor.game.snapshot().history.length, 1);
  await tutor.takeback();
  assert.equal(tutor.game.snapshot().history.length, 1);
  assert.ok(tutor.game.isPlayersTurn);
});

test("ask mode never notifies on moves", async () => {
  await tutor.newGame("w");
  tutor.updateSettings({ coachMode: "ask" });
  const ev = await tutor.playerMove("g1", "h3");
  assert.equal(ev.notify, false);
  tutor.updateSettings({ coachMode: "turn" });
});

test("strength model: low levels pick weaker moves, top levels play the best move", () => {
  const fake: Analysis = {
    fen: new Chess().fen(),
    depth: 10,
    lines: [0, -40, -150, -600].map((cp, i) => ({
      rank: i + 1,
      uci: `m${i}`,
      san: `m${i}`,
      score: { cp, mate: null },
      pv: [],
    })),
  };
  const count = (lvl: number) => {
    let notBest = 0;
    for (let i = 0; i < 2000; i++) if (chooseMove(fake, levelInfo(lvl)).rank !== 1) notBest++;
    return notBest / 2000;
  };
  const l1 = count(1),
    l5 = count(5),
    l9 = count(9);
  assert.ok(l1 > 0.4, `level 1 should often miss the best move (${l1})`);
  assert.ok(l5 < l1, `level 5 (${l5}) should be stronger than level 1 (${l1})`);
  assert.equal(l9, 0);
});

test("rewind keeps the first N plies, trims move quality, and lets the student retry", async () => {
  await tutor.newGame("w");
  await tutor.playerMove("e2", "e4");
  await tutor.playerMove("g1", "f3");
  assert.equal(tutor.game.plyCount, 4);
  assert.equal(tutor.game.snapshot().plies[0].quality, "book");
  const ev = await tutor.rewind(2);
  assert.equal(tutor.game.plyCount, 2);
  assert.ok(tutor.game.isPlayersTurn);
  assert.match(ev.text, /undoing/);
  const plies = tutor.game.snapshot().plies;
  assert.equal(plies.length, 2);
  assert.ok(plies[1].eval, "positions keep their evaluation");
});

test("rewinding to a position where the engine is to move makes it play", async () => {
  await tutor.newGame("w");
  await tutor.playerMove("d2", "d4");
  await tutor.rewind(1); // after 1.d4, Black (engine) to move
  assert.equal(tutor.game.plyCount, 2);
  assert.ok(tutor.game.isPlayersTurn);
});

test("a long game: waiting tracks coach messages by id, past the 50 kept", async () => {
  await tutor.newGame("w");
  for (let i = 0; i < 60; i++) tutor.game.say(`comment ${i}`);
  assert.equal(tutor.game.snapshot().coach.length, 50, "only the last 50 are kept");
  tutor.updateSettings({ coachMode: "step" });
  await tutor.playerMove("e2", "e4");
  const waiting = tutor.game.waiting;
  assert.ok(waiting);
  assert.equal(waiting.afterCoachId, tutor.game.lastCoachId);
  tutor.game.say("Nice, e4 takes the centre.");
  const snap = tutor.game.snapshot();
  assert.equal(snap.coach.length, 50, "the count doesn't change...");
  assert.ok((snap.coach.at(-1)?.id ?? 0) > waiting.afterCoachId, "...but the new comment's id shows it arrived");
  tutor.updateSettings({ coachMode: "turn" });
});

// From a real game: Black, already lost (+8.5), plays 28...Bc7?? allowing Qa8+ Bb8 Qxb8#.
// Win chance barely moves in a lost position, so this used to be reviewed as "good".
const LOST_FEN = "1b1k4/1p2rp1p/1N4p1/4q3/8/Q5P1/PP3P1P/2R3K1 b - - 0 28";

test("walking into a forced mate is a blunder even in a lost position", async () => {
  await tutor.newGame("b", LOST_FEN);
  tutor.updateSettings({ coachMode: "turn" });
  const ev = await tutor.playerMove("b8", "c7");
  assert.equal(tutor.game.review?.classification, "blunder");
  assert.equal(tutor.game.review?.allowsMate, 2);
  assert.match(ev.text, /allows checkmate in 2/);
  assert.doesNotMatch(ev.text, /\d{3}\.\d pawns/, "no '998.7 pawns' for mates");
  assert.equal(tutor.game.waiting?.reason, "mistake");
  assert.match(ev.text, /opponent's best answer is Qa8\+/, "the coach is told the refutation");
});

test("stalemating instead of mating is a blunder", async () => {
  await tutor.newGame("w", "k7/8/1K6/8/8/8/8/2Q5 w - - 0 1");
  const ev = await tutor.playerMove("c1", "c7"); // stalemate; Qc8# was mate
  assert.ok(tutor.game.isGameOver);
  assert.equal(tutor.game.review?.classification, "blunder");
  assert.match(ev.text, /drawn/);
});

test("delivering checkmate is reviewed as the best move", async () => {
  await tutor.newGame("w", "k7/8/1K6/8/8/8/8/2Q5 w - - 0 1");
  await tutor.playerMove("c1", "c8");
  assert.ok(tutor.game.isGameOver);
  assert.equal(tutor.game.review?.classification, "best");
});

test("a mating threat is described as mate, not as hundreds of pawns", async () => {
  // White to move, but Black threatens a back-rank mate with Rc1#.
  await tutor.newGame("w", "2r3k1/5ppp/8/8/8/8/5PPP/6K1 w - - 0 1");
  const t = await tutor.threat();
  assert.equal(t?.mate, 1);
  const { describeThreat } = await import("../src/analysis.js");
  assert.match(describeThreat(t), /threatens checkmate with Rc1#/);
});

test("material balance is spelled out for the coach", async () => {
  const { describeMaterial } = await import("../src/game.js");
  assert.equal(describeMaterial(new Chess().fen()), "level (same pieces)");
  // From the same game: bishop against knight, White a pawn up.
  assert.equal(
    describeMaterial(LOST_FEN),
    "White is up 1 (Black has 1 bishop more, White has 1 knight more, White has 1 pawn more)",
  );
  assert.match(tutor.game.describe(), /^Material: /m);
});

// ---- tactics, try_move, critical moments, game review, profile ----------------

test("tactics: a knight check that forks and uncovers an attack on the queen", async () => {
  const { moveEffect, describeEffect } = await import("../src/tactics.js");
  // From a real game: after 16...Rhe8?, Nd6+ checks, forks rook and queen, and uncovers Qd3 on f5.
  const e = moveEffect("2krr3/ppp2ppp/8/5q2/3PNb2/3Q4/PPP2PPP/R4RK1 w - - 5 17", "Nd6+");
  assert.ok(e.check && e.fork);
  assert.deepEqual(e.motifs, ["fork", "discovered attack"]);
  assert.match(describeEffect(e), /uncovers an attack by the queen on d3 on the queen on f5/);
});

test("tactics: pins to the king are found", async () => {
  const { findPins } = await import("../src/tactics.js");
  const pins = findPins("1b2k3/1pr2p1p/2r3p1/3Nq3/8/Q5P1/PP3P1P/4RRK1 b - - 6 30");
  assert.ok(pins.some((p) => p.pinned.square === "e5" && p.by.square === "e1" && p.to.piece === "k"));
});

test("try_move: checks a candidate without changing the game", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  const before = tutor.game.fen;
  const text = await tutor.tryMove("Qxf7+");
  assert.equal(tutor.game.fen, before);
  assert.match(text, /Verdict: blunder/);
  assert.match(text, /Opponent's best answer: Kxf7/);
  await assert.rejects(tutor.tryMove("Qh8"), /isn't legal/);
});

test("a forced mate on the board is flagged as a critical moment", async () => {
  const ev = await tutor.newGame("w", "k7/8/1K6/8/8/8/8/2Q5 w - - 0 1");
  assert.match(ev.text, /Critical moment: the student has a forced mate in 1/);
});

test("after a mistake the coach learns the tactic and how likely the opponent is to punish it", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "turn", level: 5 });
  const ev = await tutor.playerMove("f3", "f7");
  assert.match(ev.text, /What it does: Kxf7: king e8-f7, taking the queen on f7/);
  assert.match(ev.text, /At level 5 \(Improving\) the opponent finds a reply that punishes this/);
});

test("game review lists turning points and moves that were taken back", async () => {
  await tutor.newGame("w", BLUNDER_FEN);
  tutor.updateSettings({ coachMode: "turn" });
  await tutor.playerMove("f3", "f7"); // blunder, opponent waits
  await tutor.takeback();
  await tutor.playerMove("f1", "c4");
  const text = tutor.reviewGame();
  assert.match(text, /Taken back and retried/);
  assert.match(text, /3\.Qxf7\+ \(blunder/);
});

test("profile: recurring motifs across games are summarised", async () => {
  const { Profile } = await import("../src/profile.js");
  const prev = process.env.CHESS_TUTOR_HOME;
  process.env.CHESS_TUTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "chess-tutor-profile-"));
  try {
    const p = new Profile();
    for (const id of ["g1", "g2"]) {
      p.startGame({ id, color: "b", level: 5 });
      p.recordMistake({
        game: id,
        move: "20...b6",
        classification: "blunder",
        motifs: ["fork"],
        missed: [],
        best: "Re7",
      });
    }
    p.startGame({ id: "g3", color: "b", level: 5 });
    const s = new Profile().summary(10, "g3"); // a fresh instance reads it back from disk
    assert.match(s ?? "", /Fell for: fork, 2 times in 2 games/);
  } finally {
    process.env.CHESS_TUTOR_HOME = prev;
  }
});

test("tactics: taking back after a trade is a recapture, taking an undefended queen isn't", async () => {
  const { moveEffect } = await import("../src/tactics.js");
  // 1.e4 e5 2.Qh5 Nc6 3.Qxf7+?: Kxf7 wins the queen, it isn't just a recapture.
  const f7 = moveEffect("r1bqkbnr/pppp1Qpp/2n5/4p3/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 0 3", "Kxf7", {
    to: "f7",
    captured: "p",
  });
  assert.ok(!f7.recapture);
  assert.ok(f7.motifs.includes("hanging piece"));
  // Queen trade on d4: Nxd4 is a recapture.
  const d4 = moveEffect(
    "rnb1kbnr/pppp1ppp/8/4p3/3QP3/5N2/PPP2PPP/RNB1KB1R w KQkq - 0 4".replace("3QP3", "3qP3"),
    "Nxd4",
    { to: "d4", captured: "q" },
  );
  assert.ok(d4.recapture);
  assert.ok(!d4.motifs.includes("hanging piece"));
});

test("every legal move has a verdict, and a calm turn without a plan asks for one", async () => {
  await tutor.newGame("w", "r2q1rk1/pp2bppp/2n1bn2/3p4/3P4/2N1BN2/PP2BPPP/R2Q1RK1 w - - 4 11");
  tutor.updateSettings({ coachMode: "turn" });
  const options = (await tutor.currentOptions()) ?? "";
  const listed = options.split("Every other legal move")[1];
  assert.ok(listed, "the quick check is there");
  const named = new Set(options.match(/[KQRBNa-hO][\w+#=-]*/g));
  for (const san of new Chess(tutor.game.fen).moves()) assert.ok(named.has(san), `${san} has no verdict`);
  const ev = await tutor.playerMove("h2", "h3");
  assert.ok(ev.meta.plan === "needed" || /Critical moment|threatens/.test(ev.text), ev.text);
});
