// Position facts for the tutor: move quality, hanging pieces, threats.
// Claude explains; these functions supply the ground truth.
import { Chess, type Color, type PieceSymbol, type Square } from "chess.js";
import { type Analysis, formatWhiteScore, type Stockfish } from "./engine.js";
import { lineTactics } from "./tactics.js";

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
  /** Centipawns lost compared with the best move (capped, so a mate isn't "1000 pawns"). */
  cpLoss: number;
  /** The move lets the opponent force mate in this many of their moves. */
  allowsMate: number | null;
  /** The mover had a forced mate in this many moves and this move gave it up. */
  missedMate: number | null;
  bestSan: string;
  bestLine: string[];
  /** The opponent's best reply line after the move: the refutation, for the coach. */
  replyLine: string[];
  /** For a bad move: what the refutation does, in words, and the tactics involved. */
  refutation: string | null;
  motifs: string[];
  /** For a bad move: tactics the best move had (e.g. a fork the student missed). */
  missed: string[];
  evalBefore: string;
  evalAfter: string;
}

/** Material for `color` minus material for the other side. */
function balance(c: Chess, color: Color): number {
  let n = 0;
  for (const row of c.board())
    for (const p of row) if (p && p.type !== "k") n += p.color === color ? VALUE[p.type] : -VALUE[p.type];
  return n;
}

/** Points of material the mover is down once the captures after their move are over. */
function materialLost(fen: string, uci: string, reply: string[]): number {
  const c = new Chess(fen);
  const mover = c.turn();
  const start = balance(c, mover);
  c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  let quiet = 0;
  for (const san of reply.slice(0, 8)) {
    quiet = c.move(san).captured ? 0 : quiet + 1;
    if (quiet === 2) break;
  }
  return start - balance(c, mover);
}

/** How a move ended the game, when it did: there's no position left to analyse. */
export type Terminal = { fen: string; result: "checkmate" | "draw" };

const MATE_CP = 100_000;
/** How much of an engine line the coach sees: enough to show the student how it plays out. */
export const LINE_PLIES = 10;
const RANK: MoveClass[] = ["book", "best", "good", "inaccuracy", "mistake", "blunder"];
const worse = (a: MoveClass, b: MoveClass) => (RANK.indexOf(a) >= RANK.indexOf(b) ? a : b);

/**
 * @param before analysis of the position before the move (side to move = mover)
 * @param after  analysis of the position after the move (side to move = opponent),
 *               or how the game ended if the move ended it
 */
export function reviewMove(
  san: string,
  uci: string,
  before: Analysis,
  after: Analysis | Terminal,
  inBook: boolean,
): MoveReview {
  const best = before.lines[0];
  const bestCp = best.score.cp;
  const terminal = "result" in after ? after.result : null;
  const reply = "lines" in after ? after.lines[0] : undefined;
  // Back to the mover's point of view.
  const playedCp = terminal === "checkmate" ? MATE_CP : terminal === "draw" ? 0 : -(reply?.score.cp ?? 0);
  const replyMate = reply?.score.mate ?? null; // positive: the opponent mates
  const allowsMate = replyMate !== null && replyMate > 0 ? replyMate : null;
  const missedMate = best.score.mate !== null && best.score.mate > 0 && playedCp < MATE_CP / 2 ? best.score.mate : null;
  const rawLoss = Math.max(0, bestCp - playedCp);
  const winPctLoss = Math.max(0, winPct(bestCp) - winPct(playedCp));

  // Win chance is the main measure (as Lichess): dropping a rook when 10 up isn't a blunder.
  let classification: MoveClass =
    winPctLoss >= 30 ? "blunder" : winPctLoss >= 20 ? "mistake" : winPctLoss >= 10 ? "inaccuracy" : "good";
  // But win chance barely moves once a side is losing, so losing a rook or walking into
  // mate there would pass as "good". A learner still needs to hear about it, so unless
  // the mover is still clearly winning, big material losses count too.
  if (playedCp < 300) {
    const byCp: MoveClass =
      rawLoss >= 500 ? "blunder" : rawLoss >= 300 ? "mistake" : rawLoss >= 200 ? "inaccuracy" : "good";
    classification = worse(classification, byCp);
  }
  // Still winning easily, but a piece was simply given away: "good" would teach the wrong lesson.
  if (classification === "good" && rawLoss >= 150 && reply && materialLost(before.fen, uci, reply.pv) >= 2)
    classification = "inaccuracy";
  // Allowing a forced mate is always a blunder, unless every move did (then it's just losing).
  if (allowsMate !== null && !(best.score.mate !== null && best.score.mate < 0)) classification = "blunder";
  if (terminal === "checkmate" || uci === best.uci || rawLoss <= 5) classification = "best";
  if (inBook && classification !== "blunder" && classification !== "mistake") classification = "book";

  const evalAfter =
    terminal === "checkmate"
      ? after.fen.split(" ")[1] === "w"
        ? "0-1"
        : "1-0"
      : terminal === "draw"
        ? "½-½"
        : reply
          ? formatWhiteScore(reply.score, after.fen)
          : "?";
  const bad = classification === "inaccuracy" || classification === "mistake" || classification === "blunder";
  const reveal =
    bad && "lines" in after
      ? lineTactics(
          after.fen,
          reply?.pv ?? [],
          new Chess(before.fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }),
        )
      : null;
  const motifs = [...(reveal?.motifs ?? [])];
  if (allowsMate !== null && !motifs.includes("checkmate")) motifs.unshift("allowed mate");
  if (terminal === "draw" && bad) motifs.unshift("threw away the win");
  const missedTactics = bad ? lineTactics(before.fen, best.pv.slice(0, 3)) : null;
  const missed = [...(missedTactics?.motifs ?? [])];
  if (missedMate !== null && bad && !missed.includes("checkmate")) missed.unshift("checkmate");
  return {
    refutation: reveal?.text ?? null,
    motifs,
    missed,
    san,
    classification,
    winPctLoss: Math.round(winPctLoss),
    cpLoss: Math.round(Math.min(rawLoss, 2000)),
    allowsMate: classification === "best" ? null : allowsMate,
    missedMate: classification === "best" ? null : missedMate,
    bestSan: best.san,
    bestLine: best.pv.slice(0, LINE_PLIES),
    replyLine: reply?.pv.slice(0, LINE_PLIES) ?? [],
    evalBefore: formatWhiteScore(best.score, before.fen),
    evalAfter,
  };
}

/** What a bad move cost, in words, e.g. "allows mate in 2" or "lost about 3.5 pawns of value". */
export function describeLoss(r: MoveReview): string {
  if (r.allowsMate !== null) return `allows checkmate in ${r.allowsMate}`;
  if (r.evalAfter === "½-½") return "throws away the win: the game is drawn";
  if (r.missedMate !== null) return `missed a forced mate in ${r.missedMate}`;
  return `lost about ${(r.cpLoss / 100).toFixed(1)} pawns of value`;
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
  /** The threat is a forced mate in this many moves. */
  mate: number | null;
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
  // The side to move already has a forced mate: anything looks like a "gain" next to that, but only
  // a mate of their own would be a threat.
  const movingSideMates = (current.lines[0].score.mate ?? 0) > 0;
  const gainCp = best.score.cp - -current.lines[0].score.cp; // threatening side's view: with the move vs now
  const mate = best.score.mate !== null && best.score.mate > 0 ? best.score.mate : null;
  if (movingSideMates && mate === null)
    return { by: parts[1] as Color, san: best.san, line: best.pv.slice(0, 4), gainCp: 0, mate };
  return { by: parts[1] as Color, san: best.san, line: best.pv.slice(0, 4), gainCp: Math.round(gainCp), mate };
}

export function describeThreat(t: Threat | null): string {
  if (!t) return "No threat check (side to move is in check).";
  if (t.gainCp < 80) return `${SIDE(t.by)} has no serious threat.`;
  if (t.mate !== null)
    return `${SIDE(t.by)} threatens ${t.mate === 1 ? `checkmate with ${t.san}` : `a forced mate in ${t.mate} starting ${t.san}`} (line: ${t.line.join(" ")}).`;
  return `${SIDE(t.by)} threatens ${t.san} (worth about ${(t.gainCp / 100).toFixed(1)} pawns; line: ${t.line.join(" ")}).`;
}

export function describeAnalysis(a: Analysis): string {
  return a.lines
    .map((l) => `${l.rank}. ${l.san} (${formatWhiteScore(l.score, a.fen)}): ${l.pv.slice(0, LINE_PLIES).join(" ")}`)
    .join("\n");
}
