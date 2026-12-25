// "Show me" lines: a sequence of moves the coach attaches to a comment, which the student can
// step through on the board. They're worked out in full here (every position), so the board
// only has to display them and the real game is never touched.
import { Chess, type Color, type Square } from "chess.js";
import type { MoveClass } from "./analysis.js";

export const MAX_LINE_PLIES = 16;

export interface LinePly {
  san: string;
  from: Square;
  to: Square;
  /** Position after the move */
  fen: string;
}

export interface ShownLine {
  /** What the button says, e.g. "What Black does if you leave the knight there" */
  title: string;
  startFen: string;
  plies: LinePly[];
  /** How it ends for the student, e.g. "You lose 3 points of material", when that's clear-cut */
  result: string | null;
}

const VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Material for `color` minus material for the other side. */
function balance(c: Chess, color: Color): number {
  let n = 0;
  for (const row of c.board()) for (const p of row) if (p) n += p.color === color ? VALUE[p.type] : -VALUE[p.type];
  return n;
}

function outcome(start: Chess, end: Chess, student: Color, endsQuietly: boolean): string | null {
  if (end.isCheckmate()) return end.turn() === student ? "You're checkmated" : "You deliver checkmate";
  if (end.isDraw()) return "The game is drawn";
  // Stopping just after a capture could be halfway through an exchange, so don't count up yet.
  if (!endsQuietly) return null;
  const change = balance(end, student) - balance(start, student);
  if (change === 0) return "Material stays the same";
  const n = Math.abs(change);
  return `You ${change > 0 ? "gain" : "lose"} ${n} point${n === 1 ? "" : "s"} of material`;
}

/** Play `moves` (SAN, move numbers allowed) from `startFen`. Throws, naming the move, if one isn't legal. */
export function buildLine(startFen: string, moves: string[], title: string, student: Color): ShownLine {
  const sans = moves.map((m) => m.replace(/^\d+\.+\s*/, "").trim()).filter(Boolean);
  if (!sans.length) throw new Error("the line has no moves");
  const c = new Chess(startFen);
  const plies: LinePly[] = [];
  let quiet = true;
  for (const san of sans.slice(0, MAX_LINE_PLIES)) {
    try {
      const m = c.move(san);
      quiet = !m.captured;
      plies.push({ san: m.san, from: m.from, to: m.to, fen: m.after });
    } catch {
      throw new Error(`${san} isn't legal${plies.length ? ` after ${plies.map((p) => p.san).join(" ")}` : " there"}`);
    }
  }
  return { title, startFen, plies, result: outcome(new Chess(startFen), c, student, quiet) };
}

/** An engine line cut back to its last quiet move, so it doesn't stop halfway through an exchange. */
export function trimToQuiet(sans: string[], max = 10): string[] {
  const line = sans.slice(0, max);
  if (line.at(-1)?.includes("#")) return line;
  const last = line.findLastIndex((san) => !san.includes("x"));
  return last > 0 ? line.slice(0, last + 1) : line;
}

/** What happens if the student tries a move while exploring. */
export interface Explored {
  /** The student's move, then the opponent's best answer (unless the move ended the game). */
  plies: LinePly[];
  quality: MoveClass;
  /** White's view, e.g. "+1.3" */
  eval: string;
  /** In plain words, e.g. "Allows checkmate in 2" */
  verdict: string;
  /** How it's likely to continue, from the student's move on. */
  line: ShownLine;
}
