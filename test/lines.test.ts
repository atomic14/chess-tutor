import assert from "node:assert/strict";
import { test } from "node:test";
import { Chess } from "chess.js";
import { buildLine, trimToQuiet } from "../src/lines.js";

const START = new Chess().fen();

test("a line has every position, and accepts move numbers", () => {
  const l = buildLine(START, ["1.e4", "e5", "2. Nf3"], "Develop", "w");
  assert.deepEqual(
    l.plies.map((p) => `${p.from}${p.to}`),
    ["e2e4", "e7e5", "g1f3"],
  );
  assert.equal(new Chess(l.plies[2].fen).get("f3")?.type, "n");
  assert.equal(l.result, "Material stays the same");
});

test("an illegal move is named, with where it went wrong", () => {
  assert.throws(() => buildLine(START, ["e4", "e5", "Ke3"], "x", "w"), /Ke3 isn't legal after e4 e5/);
  assert.throws(() => buildLine(START, [], "x", "w"), /no moves/);
});

test("the result is from the student's side, and silent halfway through an exchange", () => {
  const fen = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5Q2/PPPP1PPP/RNB1KBNR w KQkq - 2 3";
  assert.equal(buildLine(fen, ["Qxf7+", "Kxf7"], "x", "w").result, null);
  assert.equal(buildLine(fen, ["Qxf7+", "Kxf7", "Nf3"], "x", "w").result, "You lose 8 points of material");
  assert.equal(buildLine(fen, ["Qxf7+", "Kxf7", "Nf3"], "x", "b").result, "You gain 8 points of material");
  const mate = ["f3", "e5", "g4", "Qh4#"];
  assert.equal(buildLine(START, mate, "x", "w").result, "You're checkmated");
  assert.equal(buildLine(START, mate, "x", "b").result, "You deliver checkmate");
});

test("engine lines are cut back to a quiet move", () => {
  assert.deepEqual(trimToQuiet(["Nf3", "Nc6", "Nxe5", "Nxe5"]), ["Nf3", "Nc6"]);
  assert.deepEqual(trimToQuiet(["Nxe5", "Nxe5"]), ["Nxe5", "Nxe5"], "nothing quiet to cut back to");
  assert.deepEqual(trimToQuiet(["Nf3", "Nc6", "Qxf7#"]), ["Nf3", "Nc6", "Qxf7#"]);
});
