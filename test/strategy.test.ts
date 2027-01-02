import assert from "node:assert/strict";
import { test } from "node:test";
import { Game } from "../src/game.js";
import { OpeningBook } from "../src/openings.js";
import { aims, describeContacts, planKey, readStrategy } from "../src/strategy.js";

test("the opening: development and castling come first", () => {
  const s = readStrategy("r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3");
  assert.equal(s.phase, "opening");
  assert.deepEqual(s.sides.w.undeveloped, ["b1", "c1", "f1"]);
  assert.match(aims(s, "w")[0], /finish developing/);
  assert.match(aims(s, "w")[1], /castled/);
});

test("pawn structure: passed, isolated and doubled pawns, and open files", () => {
  // White a5 is passed and isolated. Black's c-pawns are doubled and isolated. The d-file is open.
  const s = readStrategy("3r2k1/2p2ppp/2p5/P7/8/8/5PPP/3R2K1 w - - 0 30");
  assert.equal(s.phase, "endgame");
  assert.deepEqual(s.sides.w.passed, ["a5"]);
  assert.deepEqual(s.sides.w.isolated, ["a5"]);
  assert.deepEqual(s.sides.b.doubledFiles, ["c"]);
  assert.deepEqual(s.sides.b.isolated.sort(), ["c6", "c7"]);
  assert.deepEqual(s.sides.b.passed, ["c6"], "only the front pawn of a doubled pair counts");
  assert.deepEqual(s.openFiles, ["b", "d", "e"]);
  assert.match(aims(s, "w").join("; "), /push the passed pawn \(a5\)/);
});

test("an outpost is held by a pawn and can't be challenged by one, for either side", () => {
  const white = readStrategy("4k3/pp3ppp/3p4/8/2P1P3/8/PP3PPP/4K1N1 w - - 0 20");
  assert.ok(white.sides.w.outposts.includes("d5"));
  const challenged = readStrategy("4k3/ppp2ppp/3p4/8/2P1P3/8/PP3PPP/4K1N1 w - - 0 20");
  assert.ok(!challenged.sides.w.outposts.includes("d5"), "the c7 pawn can come to c6");
  const black = readStrategy("4k1n1/pp3ppp/8/2p1p3/8/3P4/PP3PPP/4K3 b - - 0 20");
  assert.ok(black.sides.b.outposts.includes("d4"));
});

test("no advice for pieces the student doesn't have, or a king that's already in the centre", () => {
  const text = aims(readStrategy("6R1/3k4/4rb1p/6p1/1p1K2P1/1P4B1/2P4P/8 w - - 10 48"), "w").join("; ");
  assert.doesNotMatch(text, /knight|bring the king/);
  assert.doesNotMatch(aims(readStrategy("4k3/pp4pp/8/8/8/8/PP4PP/4KB2 w - - 0 30"), "w").join("; "), /rook/);
});

test("contacts respect blocked lines", () => {
  // From a real game: the coach said the f1 rook guarded f6, but the bishop on f2 is in the way.
  const text = describeContacts("2rr2k1/1p1bRp2/pb3Pp1/3p3p/3P3P/3B4/PP3BP1/5RK1 w - - 0 26");
  assert.match(text, /unguarded: .*pawn f6/);
  assert.match(text, /bishop d7 \(by rook e7; guarded by rook d8\)/);
});

test("a plan is asked for once the opening settles, kept, and renewed when the position changes", () => {
  const g = new Game(new OpeningBook());
  g.newGame("w");
  assert.equal(g.planDue(), null, "not on move one");
  g.newGame("w", "3r2k1/5ppp/8/8/8/8/P4PPP/3R2K1 w - - 0 30");
  assert.match(g.planDue() ?? "", /no long-term plan/);
  g.setPlan("Walk the a-pawn up the board");
  assert.equal(g.planDue(), null);
  assert.equal(g.snapshot().plan, "Walk the a-pawn up the board");
  assert.match(g.describe(), /The plan you suggested \(.*never "your plan"\).*Walk the a-pawn/);
  for (const m of ["Kf1", "Kf8", "Ke2", "Ke8", "Ke3", "Ke7", "a4"]) g.applyMove(m);
  assert.equal(g.planDue(), null, "a new plan gets time to work");
  g.applyMove("Rxd1");
  assert.match(g.planDue() ?? "", /position has changed/);
  g.rewindTo(6);
  assert.ok(g.plan, "taking back a move or two keeps the plan");
  g.newGame("w");
  assert.equal(g.plan, null);
});

test("a plan is the coach's suggestion unless the student thought of it", () => {
  const g = new Game(new OpeningBook());
  g.setPlan("Attack on the kingside");
  assert.equal(g.snapshot().planIsOwn, false);
  g.setPlan("Attack on the kingside", true);
  assert.equal(g.snapshot().planIsOwn, true);
  assert.match(g.describe(), /The student's own plan.*Attack on the kingside/);
  g.setPlan("Attack on the kingside");
  assert.equal(g.snapshot().planIsOwn, true, "passing it again keeps it theirs");
  g.setPlan("Trade into an endgame");
  assert.equal(g.snapshot().planIsOwn, false);
});

test("a new plan waits for a calm turn, but not for long", () => {
  const g = new Game(new OpeningBook());
  g.newGame("w", "3r2k1/5ppp/8/8/8/8/P4PPP/3R2K1 w - - 0 30");
  assert.equal(g.planRequest(false), null);
  for (const m of ["Kf1", "Kf8"]) g.applyMove(m);
  assert.equal(g.planRequest(false), null);
  for (const m of ["Ke2", "Ke8"]) g.applyMove(m);
  assert.match(g.planRequest(false) ?? "", /no long-term plan/);
  g.setPlan("Walk the a-pawn up the board");
  assert.equal(g.planRequest(true), null);
});

test("a bishop is hemmed in only by blocked pawns", () => {
  // From a real game: the c1 bishop's diagonal is open, though four pawns stand on its colour.
  const open = readStrategy("rnbqkb1r/ppp1pppp/8/8/3Pp3/8/PPP2PPP/R1BQKBNR w KQkq - 0 5");
  assert.equal(open.sides.w.badBishop, null);
  // The French: c8 is shut in behind e6 and d5, which are blocked by e5 and d4.
  const french = readStrategy("rnbqkbnr/pp3ppp/4p3/2ppP3/3P4/8/PPP2PPP/RNBQKBNR b KQkq - 0 4");
  assert.equal(french.sides.b.badBishop, "c8");
});

test("shuffling pieces doesn't change the plan key; losing the queens does", () => {
  const base = planKey("r2q1rk1/ppp2ppp/8/8/8/8/PPP2PPP/R2Q1RK1 w - - 0 15", "w");
  assert.equal(planKey("r2q1r1k/ppp2ppp/8/8/8/8/PPP2PPP/R3QRK1 w - - 0 17", "w"), base);
  assert.notEqual(planKey("r4rk1/ppp2ppp/8/8/8/8/PPP2PPP/R4RK1 w - - 0 17", "w"), base);
});

test("the coach is told when a position repeats, and which moves would make it a draw", () => {
  const g = new Game(new OpeningBook());
  g.newGame("w");
  const shuffle = ["Nf3", "Nf6", "Ng1", "Ng8"];
  for (const m of shuffle) g.applyMove(m);
  assert.match(g.describe(), /Repetition .*on the board twice; a third time is a draw/);
  for (const m of shuffle.slice(0, 3)) g.applyMove(m);
  assert.match(g.describe(), /a draw at once by repetition: Ng8/);
  g.applyMove("Ng8");
  assert.ok(g.isGameOver);
  assert.doesNotMatch(g.describe(), /Repetition \(/);
  g.newGame("w");
  g.applyMove("e4");
  assert.doesNotMatch(g.describe(), /Repetition \(/);
});
