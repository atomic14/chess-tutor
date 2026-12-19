// Kokoro text-to-speech, run in a child process (see tts.ts):
//  - synthesis is CPU-heavy and would otherwise stall the MCP server and board API
//  - libraries here may write to stdout, which in the main process belongs to MCP
// Messages: { id, text, voice } in -> { id, wav } | { id, error } out; { status } on load.
import { KokoroTTS } from "kokoro-js";

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
let tts: Promise<KokoroTTS> | null = null;

function load(): Promise<KokoroTTS> {
  tts ??= (async () => {
    process.send!({ status: "loading" });
    const t = await KokoroTTS.from_pretrained(MODEL, { dtype: "q8", device: "cpu" });
    process.send!({ status: "ready" });
    return t;
  })().catch((e) => {
    process.send!({ status: "error", error: String(e?.message ?? e) });
    tts = null;
    throw e;
  });
  return tts;
}

/** Encode mono float samples as 16-bit PCM WAV. */
function wav(samples: Float32Array, rate: number): Buffer {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++)
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return buf;
}

/** Split into sentences (Kokoro handles ~500 tokens per call; short chunks also sound better). */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function synthesize(text: string, voice: string, speed = 1): Promise<Buffer> {
  const t = await load();
  const parts: Float32Array[] = [];
  let rate = 24000;
  for (const s of sentences(text)) {
    const audio = await t.generate(s, { voice: voice as never, speed });
    rate = audio.sampling_rate;
    parts.push(audio.audio as Float32Array, new Float32Array(Math.round(rate * 0.12))); // short pause between sentences
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Float32Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return wav(all, rate);
}

/**
 * Send a message and wait until it has actually gone. Synthesis is CPU-bound and chained
 * straight into the next job, so without this the IPC write sits unflushed until the whole
 * queue is done, and the first sentence arrives no sooner than the last.
 */
function sendNow(msg: unknown): Promise<void> {
  return new Promise((resolve) => process.send!(msg, undefined, {}, () => setImmediate(resolve)));
}

// One job at a time, in order. Queued (not yet started) speech can be cancelled, e.g.
// when the student moves on and the old commentary no longer matters.
interface Job {
  id?: number;
  run: () => Promise<void>;
}
const jobs: Job[] = [];
let running = false;

async function pump() {
  if (running) return;
  running = true;
  while (jobs.length) await jobs.shift()!.run();
  running = false;
}

const warmed = new Set<string>();
process.on(
  "message",
  (msg: { id?: number; text?: string; voice?: string; speed?: number; preload?: boolean; cancel?: boolean }) => {
    if (msg.cancel) {
      const dropped = jobs.filter((j) => j.id !== undefined);
      for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].id !== undefined) jobs.splice(i, 1);
      for (const j of dropped) process.send!({ id: j.id, error: "cancelled" });
      return;
    }
    if (msg.preload) {
      // The first synthesis with a voice is several times slower (voice data loads, the
      // runtime warms up), so do a throwaway one now rather than on the first real message.
      const voice = msg.voice ?? "af_heart";
      if (warmed.has(voice)) return;
      warmed.add(voice);
      jobs.push({
        run: async () => {
          const t = Date.now();
          try {
            await synthesize("Ready.", voice);
            process.stderr.write(`warmed ${voice} in ${Date.now() - t} ms\n`);
          } catch {
            warmed.delete(voice);
          }
        },
      });
      void pump();
      return;
    }
    jobs.push({
      id: msg.id,
      run: async () => {
        try {
          const buf = await synthesize(msg.text!, msg.voice ?? "af_heart", msg.speed ?? 1);
          await sendNow({ id: msg.id, wav: buf.toString("base64") });
        } catch (e) {
          await sendNow({ id: msg.id, error: String((e as Error)?.message ?? e) });
        }
      },
    });
    void pump();
  },
);
process.on("disconnect", () => process.exit(0));
