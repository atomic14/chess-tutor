// Warnings the board gives by itself, at once: a student playing fast can be a move ahead of the coach.
// No engine here, so the board UI can use it too.
import { Chess, type Color } from "chess.js";

/** Is this side clearly better? `evalText` is White's view, e.g. "+1.3" or "-M2"; unknown counts as better. */
function isBetter(evalText: string | null, side: Color): boolean {
  if (!evalText) return true;
  const mate = /^(-?)M/.exec(evalText);
  const white = mate ? (mate[1] ? -1 : 1) * Number.POSITIVE_INFINITY : Number(evalText);
  return (side === "w" ? white : -white) >= 1;
}

/** Would this move throw away a better position by leaving the opponent stalemated? */
export function wastesWin(fen: string, move: { from: string; to: string }, evalText: string | null): boolean {
  const c = new Chess(fen);
  const side = c.turn();
  try {
    c.move({ ...move, promotion: "q" });
  } catch {
    return false;
  }
  return c.isStalemate() && isBetter(evalText, side);
}

/** Can the side to move give checkmate right now? */
export const hasMateInOne = (fen: string): boolean => new Chess(fen).moves().some((san) => san.endsWith("#"));
