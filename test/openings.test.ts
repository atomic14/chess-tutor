import assert from "node:assert/strict";
import { test } from "node:test";
import { Chess } from "chess.js";
import { OpeningBook } from "../src/openings.js";

const book = new OpeningBook();
const play = (sans: string) => {
  const c = new Chess();
  for (const m of sans.split(" ")) c.move(m);
  return book.status(new Chess().fen(), c.history({ verbose: true }));
};

test("loads the dataset", () => assert.ok(book.size > 3000));

test("names a known line and stays in book", () => {
  const s = play("e4 e5 Nf3 Nc6 Bc4");
  assert.equal(s.opening?.name, "Italian Game");
  assert.ok(s.inBook);
  assert.ok(s.continuations.some((c) => c.san === "Bc5"));
});

test("finds openings by position (transposition)", () => {
  const s = play("Nf3 d5 d4");
  assert.ok(s.opening);
  assert.equal(s.opening!.eco[0], "D"); // a 1.d4 d5 opening, reached via 1.Nf3
});

test("reports where the game left book", () => {
  const s = play("e4 e5 Nf3 Nc6 Bc4 Bc5 a4 a5 h4 h5");
  assert.equal(s.inBook, false);
  assert.ok(s.leftBook);
  assert.ok(s.opening, "keeps the last named opening");
});

test("engine book moves are legal and favour main lines", () => {
  const counts: Record<string, number> = {};
  for (let i = 0; i < 300; i++) {
    const m = book.pickMove(new Chess().fen())!;
    counts[m] = (counts[m] ?? 0) + 1;
  }
  assert.ok((counts.e4 ?? 0) + (counts.d4 ?? 0) > 50, JSON.stringify(counts));
});

test("engine avoids offbeat book replies", () => {
  const c = new Chess();
  c.move("e4");
  for (let i = 0; i < 300; i++) {
    const m = book.pickMove(c.fen())!;
    assert.ok(!["a5", "g5", "h5", "Na6", "f5", "h6", "Nh6"].includes(m), `played offbeat ${m}`);
  }
});
