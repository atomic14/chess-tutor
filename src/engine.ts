// Stockfish over UCI, plus a strength model for playing at beginner level.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import { Chess } from "chess.js";

export interface Score {
  /** Centipawns from the side to move's point of view (mate converted to ±100000 - plies). */
  cp: number;
  /** Mate in N (positive: side to move mates), if any. */
  mate: number | null;
}

export interface EngineLine {
  rank: number;
  uci: string;
  san: string;
  score: Score;
  /** Principal variation in SAN. */
  pv: string[];
}

export interface Analysis {
  fen: string;
  depth: number;
  lines: EngineLine[];
}

const CANDIDATES = [
  process.env.STOCKFISH_PATH,
  "/opt/homebrew/bin/stockfish",
  "/usr/local/bin/stockfish",
  "/usr/bin/stockfish",
  "/usr/games/stockfish",
];

export function findStockfish(): string | null {
  for (const p of CANDIDATES) if (p && fs.existsSync(p)) return p;
  return null;
}

const MATE = 100_000;
export const scoreToCp = (s: Score) => s.cp;

/** Human-friendly score from White's point of view, e.g. "+1.3", "-0.4", "M3", "-M2". */
export function formatWhiteScore(score: Score, fen: string): string {
  const sign = fen.split(" ")[1] === "w" ? 1 : -1;
  if (score.mate !== null) {
    const m = score.mate * sign;
    return m > 0 ? `M${m}` : `-M${-m}`;
  }
  const v = (score.cp * sign) / 100;
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
}

function uciToSanLine(fen: string, uciMoves: string[]): string[] {
  const chess = new Chess(fen);
  const out: string[] = [];
  for (const u of uciMoves) {
    try {
      out.push(chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san);
    } catch {
      break;
    }
  }
  return out;
}

export class Stockfish {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private listeners: ((line: string) => void)[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private multiPv = 1;

  constructor(path: string) {
    this.proc = spawn(path, [], { stdio: "pipe" });
    this.proc.stdout.setEncoding("utf-8");
    this.proc.stdout.on("data", (d: string) => {
      this.buffer += d;
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, i).trim();
        this.buffer = this.buffer.slice(i + 1);
        for (const l of [...this.listeners]) l(line);
      }
    });
    this.proc.on("error", (e) => console.error("[chess-tutor] stockfish error:", e));
  }

  private send(cmd: string) {
    this.proc.stdin.write(`${cmd}\n`);
  }

  private waitFor(pred: (line: string) => boolean, onLine?: (line: string) => void): Promise<string> {
    return new Promise((resolve) => {
      const l = (line: string) => {
        onLine?.(line);
        if (pred(line)) {
          this.listeners = this.listeners.filter((x) => x !== l);
          resolve(line);
        }
      };
      this.listeners.push(l);
    });
  }

  /** Serialise access: one search at a time. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async init() {
    await this.exclusive(async () => {
      this.send("uci");
      await this.waitFor((l) => l === "uciok");
      this.send("setoption name Hash value 64");
      this.send("isready");
      await this.waitFor((l) => l === "readyok");
    });
  }

  analyse(fen: string, opts: { depth?: number; multiPv?: number } = {}): Promise<Analysis> {
    const depth = opts.depth ?? 14;
    const multiPv = Math.max(1, opts.multiPv ?? 1);
    return this.exclusive(async () => {
      if (multiPv !== this.multiPv) {
        this.send(`setoption name MultiPV value ${multiPv}`);
        this.multiPv = multiPv;
      }
      const lines = new Map<number, { depth: number; score: Score; pv: string[] }>();
      this.send(`position fen ${fen}`);
      this.send(`go depth ${depth}`);
      await this.waitFor(
        (l) => l.startsWith("bestmove"),
        (l) => {
          if (!l.startsWith("info ") || !l.includes(" pv ") || l.includes("lowerbound") || l.includes("upperbound"))
            return;
          const t = l.split(" ");
          const get = (k: string) => t[t.indexOf(k) + 1];
          const d = Number(get("depth"));
          const rank = Number(get("multipv") ?? 1) || 1;
          const kind = get("score"),
            val = Number(t[t.indexOf("score") + 2]);
          const score: Score =
            kind === "mate" ? { mate: val, cp: val > 0 ? MATE - val : -MATE - val } : { mate: null, cp: val };
          lines.set(rank, { depth: d, score, pv: t.slice(t.indexOf("pv") + 1) });
        },
      );
      const sorted = [...lines.entries()].sort((a, b) => a[0] - b[0]);
      return {
        fen,
        depth,
        lines: sorted.map(([rank, l]) => {
          const san = uciToSanLine(fen, l.pv);
          return { rank, uci: l.pv[0], san: san[0], score: l.score, pv: san };
        }),
      };
    });
  }

  quit() {
    try {
      this.send("quit");
    } catch {
      /* ignore */
    }
  }
}

// ---- Strength model ---------------------------------------------------------
// Stockfish's own UCI_Elo floor (~1320) is far too strong for a new player, so we
// weaken it ourselves: analyse several candidate moves and pick one at random,
// with moves that lose more being exponentially less likely. Lower levels use a
// higher "temperature" so they regularly choose second-rate or bad moves.

export { LEVELS, levelInfo, type StrengthLevel } from "./levels.js";

import type { StrengthLevel } from "./levels.js";

/**
 * How likely the strength model is to play each line of an analysis (same order, sums to 1).
 * Lines without a move get 0.
 */
export function choiceWeights(analysis: Analysis, level: StrengthLevel): number[] {
  const lines = analysis.lines;
  if (!lines.length) return [];
  if (lines.filter((l) => l.uci).length === 1 || level.temperatureCp <= 0)
    return lines.map((_, i) => (i === 0 ? 1 : 0));
  // Never pass up a forced mate it has found, and never walk into a quick mate if avoidable:
  // even beginners notice "mate in 1".
  const best = lines[0].score.cp;
  const weights = lines.map((l) => {
    if (!l.uci) return 0;
    const loss = Math.max(0, best - l.score.cp);
    if (l.score.mate !== null && l.score.mate < 0 && l.score.mate > -2 && best > -MATE / 2) return 0;
    return Math.exp(-Math.min(loss, 2000) / level.temperatureCp);
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  return weights.map((w) => w / total);
}

/** Pick a move from an analysis according to a strength level. */
export function chooseMove(analysis: Analysis, level: StrengthLevel, rand = Math.random): EngineLine {
  const weights = choiceWeights(analysis, level);
  let r = rand();
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r <= 0 && weights[i] > 0) return analysis.lines[i];
  }
  return analysis.lines[0];
}
