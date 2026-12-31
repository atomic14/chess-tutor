import assert from "node:assert/strict";
import { test } from "node:test";
import { type Analysis, reviewMove } from "../src/analysis.js";
import { hasMateInOne, wastesWin } from "../src/warnings.js";

const MATE_OR_STALEMATE = "7k/7P/4K3/R5P1/5P2/8/8/8 w - - 0 1";

test("the board stops a stalemate only when it throws away a better position", () => {
  const fen = "7k/8/5K2/8/8/8/8/6Q1 w - - 0 1";
  const stalemate = { from: "g1", to: "g6" };
  assert.equal(wastesWin(fen, stalemate, "M2"), true);
  assert.equal(wastesWin(fen, stalemate, "+9.3"), true);
  assert.equal(wastesWin(fen, stalemate, null), true, "no engine: better safe");
  assert.equal(wastesWin(fen, stalemate, "-M3"), false, "a draw is a good result from here");
  assert.equal(wastesWin(fen, stalemate, "+0.0"), false);
  assert.equal(wastesWin(fen, { from: "g1", to: "g7" }, "M2"), false, "checkmate");
  assert.equal(wastesWin(fen, { from: "g1", to: "g2" }, "M2"), false);
  const black = "8/8/8/8/8/5k2/8/6qK b - - 0 1".replace("6qK", "7K").replace("/8/7K", "/4q3/7K");
  assert.equal(wastesWin(black, { from: "e2", to: "f2" }, "-M1"), true, "works for Black too");
});

test("a checkmate in one is noticed", () => {
  assert.equal(hasMateInOne("7k/8/5K2/8/8/8/8/6Q1 w - - 0 1"), true);
  assert.equal(hasMateInOne(MATE_OR_STALEMATE), false);
  assert.equal(hasMateInOne("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"), false);
});

test("simply giving a piece away isn't good, even when still winning easily", () => {
  const line = (san: string, uci: string, cp: number, pv = [san]) => ({
    rank: 1,
    san,
    uci,
    score: { cp, mate: null },
    pv,
  });
  const analysis = (fen: string, l: ReturnType<typeof line>): Analysis => ({ fen, depth: 14, lines: [l] });
  // The knight can check on f6, where the king takes it, or on e7, where it's safe.
  const fen = "4r3/2P2k2/8/3N4/1BB5/8/5PPP/5K2 w - - 0 1";
  const best = analysis(fen, line("Ne7+", "d5e7", 900));
  const lost = analysis(
    "4r3/2P2k2/5N2/8/1BB5/8/5PPP/5K2 b - - 1 1",
    line("Kxf6", "f7f6", -690, ["Kxf6", "Bd2", "Rc8"]),
  );
  assert.equal(reviewMove("Nf6+", "d5f6", best, lost, false).classification, "inaccuracy");
  const quiet = analysis("4r3/2P2k2/8/3N4/1BB5/5P2/6PP/5K2 b - - 0 1", line("Rc8", "e8c8", -690, ["Rc8", "Ke2"]));
  assert.equal(reviewMove("f3", "f2f3", best, quiet, false).classification, "good", "nothing was lost, just slower");
});
