import assert from "node:assert/strict";
import { test } from "node:test";
import { toSpeech } from "../src/tts.js";

test("reads chess notation as words", () => {
  assert.equal(toSpeech("1.e4 e5 2.Nf3"), "e4 e5 knight f3");
  assert.equal(toSpeech("Then Nxe5+ wins."), "Then knight takes e5, check wins.");
  assert.equal(toSpeech("3...Bc5 is the Giuoco Piano."), "bishop c5 is the Giuoco Piano.");
  assert.equal(toSpeech("exd5 opens the file"), "e takes d5 opens the file");
  assert.equal(toSpeech("Qh5# is mate"), "queen h5, checkmate is mate");
  assert.equal(toSpeech("O-O or O-O-O?"), "castles kingside or castles queenside?");
  assert.equal(toSpeech("e8=Q"), "e8 promotes to queen");
});

test("leaves ordinary text alone and strips markdown", () => {
  assert.equal(toSpeech("You're **2.5 pawns** up."), "You're 2.5 pawns up.");
  assert.equal(toSpeech("Be careful: your knight on e4 is loose."), "Be careful: your knight on e4 is loose.");
  assert.equal(toSpeech("See [this](http://x)"), "See this");
});

import { speechParts } from "../src/tts.js";

test("splits messages into sentence parts, and a long first sentence at a comma", () => {
  assert.deepEqual(speechParts("Nice! Your knight on f3 is strong. Now, what about e5?"), [
    "Nice!",
    "Your knight on f3 is strong.",
    "Now, what about e5?",
  ]);
  assert.deepEqual(
    speechParts(
      "Before you move anything, check whether your opponent has any threats against your pieces. Then decide.",
    ),
    ["Before you move anything,", "check whether your opponent has any threats against your pieces.", "Then decide."],
  );
  assert.deepEqual(speechParts("One long sentence without a break"), ["One long sentence without a break"]);
});

test("keeps question marks after squares", () => {
  assert.equal(toSpeech("What about e5?"), "What about e5?");
});
