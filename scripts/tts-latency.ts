// Time from "message arrives" to each sentence part being ready, as the server does it.
import { Speech, speechParts } from "../src/tts.js";

const msg =
  process.argv[2] ??
  "Welcome! Control the centre with your pawns early on. Knights and bishops should come out before you move your queen. And try to castle within the first ten moves, so your king is safe.";
const speech = new Speech();
speech.start("af_heart");
await speech.speak("Warm.", "af_heart"); // after model load + warm-up
console.log("parts:", speechParts(msg));
const t = Date.now();
speech.prefetch(msg, "af_heart");
await Promise.all(
  speechParts(msg).map((_, i) =>
    speech
      .part(msg, i, "af_heart")
      .then((w) =>
        console.log(`part ${i} ready at ${Date.now() - t} ms (${((w.length - 44) / 48000).toFixed(1)} s audio)`),
      ),
  ),
);
speech.stop();
