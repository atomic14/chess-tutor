// Downloads the Kokoro model if needed, then times a sample sentence and writes it to a WAV file.
// Usage: npm run tts:check [-- voice] [-- --play]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Speech } from "../src/tts.js";

const voice = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "af_heart";
const speech = new Speech();
speech.onStatus = () => console.error(`status: ${speech.status}${speech.error ? ` (${speech.error})` : ""}`);
let t = Date.now();
const text = "Nice move! Your knight on f3 controls the centre. What is Black threatening after Nxe5+?";
const wav = await speech.speak(text, voice);
console.error(`first sentence set (incl. model load): ${Date.now() - t} ms`);
t = Date.now();
await speech.speak("Look at the e5 pawn. Is it defended?", voice);
console.error(`warm synthesis: ${Date.now() - t} ms`);
const out = path.join(os.tmpdir(), `chess-tutor-${voice}.wav`);
fs.writeFileSync(out, wav);
console.error(`wrote ${out} (${(wav.length / 1024).toFixed(0)} KB, ${(wav.length / 48000).toFixed(1)} s)`);
if (process.argv.includes("--play")) spawnSync("afplay", [out]);
speech.stop();
