// Text-to-speech for coach messages, using Kokoro in a child process (tts-worker.ts).
import { type ChildProcess, fork } from "node:child_process";
import path from "node:path";

export type SpeechStatus = "off" | "loading" | "ready" | "error";

export const VOICES = [
  { id: "af_heart", label: "Heart (US, female)" },
  { id: "af_bella", label: "Bella (US, female)" },
  { id: "bf_emma", label: "Emma (UK, female)" },
  { id: "am_michael", label: "Michael (US, male)" },
  { id: "am_fenrir", label: "Fenrir (US, male)" },
  { id: "bm_george", label: "George (UK, male)" },
  { id: "bm_fable", label: "Fable (UK, male)" },
] as const;

const PIECES: Record<string, string> = { K: "king", Q: "queen", R: "rook", B: "bishop", N: "knight" };

/** Make coach text speakable: drop markdown, and read chess notation as words ("Nxe5+" -> "knight takes e5, check"). */
export function toSpeech(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links
    .replace(/^\s*(#+|>)\s*/gm, "") // markdown headings and quotes
    .replace(/[*_`]+/g, "") // emphasis and code
    .replace(/\b\d+\.(\.\.)?\s*(?=[KQRBNO]|[a-h][1-8x])/g, "") // move numbers: 1.e4, 3...Bc5 (not "2.5 pawns")
    .replace(/\bO-O-O\b/g, "castles queenside")
    .replace(/\bO-O\b/g, "castles kingside")
    .replace(
      /\b([KQRBN])?([a-h])?([1-8])?(x)?([a-h][1-8])(?:=([QRBN]))?([+#])?(\?\?|\?!|!\?|!!|\?|!)?(?=[\s,.;:)!?]|$)/g,
      (m, piece, file, _rank, capture, square, promo, check) => {
        // Leave plain squares ("e4") alone unless something else marks it as a move.
        if (!piece && !capture && !promo && !check) return m; // keeps "e5?" as a question
        const who = piece ? PIECES[piece] : (file ?? ""); // pawn captures are named by file: "e takes d5"
        const words = [who, capture ? "takes" : "", square];
        if (promo) words.push(`promotes to ${PIECES[promo]}`);
        let out = words.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        if (check === "+") out += ", check";
        if (check === "#") out += ", checkmate";
        return out;
      },
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Split speakable text into sentence-sized parts. Each part is synthesised and played
 * separately, so the first can play while the rest are still being made. The time to
 * first sound is roughly a third of the first part's spoken length, so a long first
 * sentence is split at its first comma.
 */
export function speechParts(text: string): string[] {
  const parts = toSpeech(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const first = parts[0];
  if (first && first.length > 60) {
    const comma = first.indexOf(", ", 8);
    if (comma > 0 && comma < first.length - 15) parts.splice(0, 1, first.slice(0, comma + 1), first.slice(comma + 2));
  }
  return parts;
}

export class Speech {
  status: SpeechStatus = "off";
  error: string | null = null;
  onStatus: () => void = () => {};
  private worker: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (b: Buffer) => void; reject: (e: Error) => void }>();
  private cache = new Map<string, Promise<Buffer>>();

  /** Start the worker, load the model (downloads ~90 MB on first use) and warm up a voice. */
  start(voice = "af_heart") {
    if (this.worker) {
      this.worker.send({ preload: true, voice });
      return;
    }
    const script = path.join(import.meta.dirname, "tts-worker.ts");
    // Inherit the tsx loader from our own execArgv; keep the worker's stdout away from MCP's.
    const w = fork(script, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    w.stdout?.on("data", (d) => process.stderr.write(`[tts] ${d}`));
    w.stderr?.on("data", (d) => process.stderr.write(`[tts] ${d}`));
    w.on("message", (m: { id?: number; wav?: string; error?: string; status?: SpeechStatus }) => {
      if (m.status) {
        this.status = m.status;
        this.error = m.status === "error" ? (m.error ?? "unknown error") : null;
        this.onStatus();
        return;
      }
      const p = m.id !== undefined ? this.pending.get(m.id) : undefined;
      if (!p) return;
      this.pending.delete(m.id!);
      if (m.wav) p.resolve(Buffer.from(m.wav, "base64"));
      else p.reject(new Error(m.error ?? "speech failed"));
    });
    w.on("exit", (code) => {
      this.worker = null;
      for (const p of this.pending.values()) p.reject(new Error("speech worker exited"));
      this.pending.clear();
      this.cache.clear();
      if (this.status !== "off") {
        this.status = "error";
        this.error = `speech worker exited (${code})`;
        this.onStatus();
      }
    });
    this.worker = w;
    this.status = "loading";
    this.onStatus();
    w.send({ preload: true, voice });
  }

  /** Start synthesising every part of a message, in order (the worker queues them). */
  prefetch(text: string, voice: string, speed = 1) {
    for (const part of speechParts(text)) this.synth(part, voice, speed).catch(() => {});
  }

  /** WAV audio for one part of a message. */
  part(text: string, index: number, voice: string, speed = 1): Promise<Buffer> {
    const parts = speechParts(text);
    if (index < 0 || index >= parts.length) return Promise.reject(new Error("no such part"));
    return this.synth(parts[index], voice, speed);
  }

  /** WAV audio for a whole text (used by the check scripts). */
  speak(text: string, voice: string, speed = 1): Promise<Buffer> {
    return this.synth(toSpeech(text), voice, speed);
  }

  /** Synthesise already-speakable text (cached, so replays and repeat requests are free). */
  private synth(spoken: string, voice: string, speed: number): Promise<Buffer> {
    this.start();
    const key = `${voice}|${speed}|${spoken}`;
    let p = this.cache.get(key);
    if (!p) {
      p = new Promise<Buffer>((resolve, reject) => {
        const id = this.nextId++;
        this.pending.set(id, { resolve, reject });
        this.worker!.send({ id, text: spoken, voice, speed });
      });
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
      if (this.cache.size > 120) this.cache.delete(this.cache.keys().next().value!);
    }
    return p;
  }

  /** Drop speech that hasn't started being synthesised yet (the current sentence finishes). */
  cancelQueued() {
    this.worker?.send({ cancel: true });
  }

  stop() {
    this.status = "off";
    this.worker?.kill();
    this.worker = null;
  }
}
