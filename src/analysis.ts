// Position facts for the tutor: move quality, hanging pieces, threats.
// Claude explains; these functions supply the ground truth.
import { Chess, type Color, type PieceSymbol, type Square } from "chess.js";
import { type Analysis, formatWhiteScore, type Stockfish } from "./engine.js";

const VALUE: Record<PieceSymbol, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
const NAME: Record<PieceSymbol, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");

// ---- Move classification ----------------------------------------------------
// Uses win-probability loss (as Lichess does) rather than raw centipawns, so
// dropping 2 pawns when already 10 up isn't called a blunder.

/** Win chance (0-100) for the side whose score this is. */
export const winPct = (cp: number) =>
  50 + 50 * (2 / (1 + Math.exp(-0.00368208 * Math.max(-3000, Math.min(3000, cp)))) - 1);

export type MoveClass = "book" | "best" | "good" | "inaccuracy" | "mistake" | "blunder";

export interface MoveReview {
  san: string;
  classification: MoveClass;
  /** Win-chance lost by the move, percentage points. */
  winPctLoss: number;
  /** Centipawns lost compared with the best move. */
  cpLoss: number;
  bestSan: string;
  bestLine: string[];
  evalBefore: string;
  evalAfter: string;
}

/**
 * @param before analysis of the position before the move (side to move = mover)
 * @param after  analysis of the position after the move (side to move = opponent)
 */
export function reviewMove(san: string, uci: string, before: Analysis, after: Analysis, inBook: boolean): MoveReview {
  const best = before.lines[0];
  const bestCp = best.score.cp;
  const playedCp = -(after.lines[0]?.score.cp ?? 0); // back to the mover's point of view
  const cpLoss = Math.max(0, bestCp - playedCp);
  const winPctLoss = Math.max(0, winPct(bestCp) - winPct(playedCp));
  let classification: MoveClass =
    winPctLoss >= 30 ? "blunder" : winPctLoss >= 20 ? "mistake" : winPctLoss >= 10 ? "inaccuracy" : "good";
  if (uci === best.uci || cpLoss <= 5) classification = "best";
  if (inBook && classification !== "blunder" && classification !== "mistake") classification = "book";
  return {
    san,
    classification,
    winPctLoss: Math.round(winPctLoss),
    cpLoss: Math.round(cpLoss),
    bestSan: best.san,
    bestLine: best.pv.slice(0, 6),
    evalBefore: formatWhiteScore(best.score, before.fen),
    evalAfter: after.lines[0] ? formatWhiteScore(after.lines[0].score, after.fen) : "?",
  };
}

// ---- Hanging pieces -----------------------------------------------------------

export interface LoosePiece {
  square: Square;
  color: Color;
  piece: PieceSymbol;
  attackers: Square[];
  defenders: Square[];
  reason: "undefended" | "attacked by a cheaper piece";
}

/**
 * Pieces that are attacked and either undefended or attacked by something worth less.
 * A static check: it doesn't look at pins or tactics, Stockfish covers those.
 */
export function loosePieces(fen: string): LoosePiece[] {
  const chess = new Chess(fen);
  const out: LoosePiece[] = [];
  for (const row of chess.board())
    for (const p of row) {
      if (!p || p.type === "k") continue;
      const enemy: Color = p.color === "w" ? "b" : "w";
      const attackers = chess.attackers(p.square, enemy);
      if (!attackers.length) continue;
      const defenders = chess.attackers(p.square, p.color);
      const cheapest = Math.min(...attackers.map((s) => VALUE[chess.get(s)!.type]));
      if (!defenders.length)
        out.push({ square: p.square, color: p.color, piece: p.type, attackers, defenders, reason: "undefended" });
      else if (cheapest < VALUE[p.type])
        out.push({
          square: p.square,
          color: p.color,
          piece: p.type,
          attackers,
          defenders,
          reason: "attacked by a cheaper piece",
        });
    }
  return out;
}

export function describeLoose(pieces: LoosePiece[]): string {
  if (!pieces.length) return "No hanging pieces.";
  return pieces
    .map(
      (p) =>
        `${SIDE(p.color)} ${NAME[p.piece]} on ${p.square} is ${p.reason === "undefended" ? "attacked and undefended" : "attacked by a cheaper piece"} (attackers: ${p.attackers.join(", ")}${p.defenders.length ? `; defenders: ${p.defenders.join(", ")}` : ""})`,
    )
    .join("\n");
}

// ---- Threats ------------------------------------------------------------------

export interface Threat {
  /** The side that would be threatening, i.e. the side NOT to move. */
  by: Color;
  san: string;
  line: string[];
  /** How much better the threatening side would be if allowed to play it, centipawns. */
  gainCp: number;
}

/**
 * "What is my opponent threatening?" Pass the move to the other side (a null move)
 * and ask Stockfish for their best move. Not possible when in check.
 */
export async function findThreat(
  engine: Stockfish,
  fen: string,
  current: Analysis,
  depth = 10,
): Promise<Threat | null> {
  const chess = new Chess(fen);
  if (chess.inCheck()) return null;
  const parts = fen.split(" ");
  parts[1] = parts[1] === "w" ? "b" : "w";
  parts[3] = "-";
  const nullFen = parts.join(" ");
  try {
    new Chess(nullFen);
  } catch {
    return null;
  }
  const a = await engine.analyse(nullFen, { depth });
  const best = a.lines[0];
  if (!best?.san) return null;
  const gainCp = best.score.cp - -current.lines[0].score.cp; // threatening side's view: with the move vs now
  return { by: parts[1] as Color, san: best.san, line: best.pv.slice(0, 4), gainCp: Math.round(gainCp) };
}

export function describeThreat(t: Threat | null): string {
  if (!t) return "No threat check (side to move is in check).";
  if (t.gainCp < 80) return `${SIDE(t.by)} has no serious threat.`;
  return `${SIDE(t.by)} threatens ${t.san} (worth about ${(t.gainCp / 100).toFixed(1)} pawns; line: ${t.line.join(" ")}).`;
}

export function describeAnalysis(a: Analysis): string {
  return a.lines
    .map((l) => `${l.rank}. ${l.san} (${formatWhiteScore(l.score, a.fen)}): ${l.pv.slice(0, 8).join(" ")}`)
    .join("\n");
}
