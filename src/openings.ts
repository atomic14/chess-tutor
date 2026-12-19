// Opening book built from the Lichess chess-openings dataset (CC0):
// https://github.com/lichess-org/chess-openings — data/openings/{a..e}.tsv
//
// Every position along every named line is indexed by its FEN (minus move counters),
// so lookups work by position and handle transpositions.

import fs from "node:fs";
import path from "node:path";
import { Chess, type Move } from "chess.js";

export interface NamedOpening {
  eco: string;
  name: string;
  pgn: string;
}

export interface BookContinuation {
  san: string;
  /** How many named lines pass through this move: a rough "main line" weight. */
  weight: number;
  /** Name of the opening reached, if the resulting position is itself named. */
  name?: string;
}

export interface OpeningStatus {
  /** Deepest named opening reached in the game so far. */
  opening: NamedOpening | null;
  /** Is the current position on a known line? */
  inBook: boolean;
  /** The first move that left the book, if any. */
  leftBook: { moveNumber: number; color: "w" | "b"; san: string } | null;
  /** Book moves from the current position, most common first. */
  continuations: BookContinuation[];
}

const DATA_DIR = path.resolve(import.meta.dirname, "..", "data", "openings");

/** Position key: piece placement, side to move, castling, en passant. */
export const positionKey = (fen: string) => fen.split(" ").slice(0, 4).join(" ");

export class OpeningBook {
  private named = new Map<string, NamedOpening>();
  private next = new Map<string, Map<string, number>>(); // position -> san -> weight
  private onLine = new Set<string>();

  constructor(dir = DATA_DIR) {
    for (const file of fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".tsv"))
      .sort()) {
      const lines = fs.readFileSync(path.join(dir, file), "utf-8").split("\n").slice(1);
      for (const line of lines) {
        const [eco, name, pgn] = line.split("\t");
        if (eco && name && pgn) this.addLine({ eco, name, pgn: pgn.trim() });
      }
    }
  }

  get size() {
    return this.named.size;
  }

  private addLine(op: NamedOpening) {
    const chess = new Chess();
    const sans = op.pgn
      .replace(/\d+\.(\.\.)?/g, " ")
      .trim()
      .split(/\s+/);
    this.onLine.add(positionKey(chess.fen()));
    for (const san of sans) {
      const before = positionKey(chess.fen());
      let move: Move;
      try {
        move = chess.move(san);
      } catch {
        return;
      } // skip malformed lines
      const moves = this.next.get(before) ?? new Map<string, number>();
      moves.set(move.san, (moves.get(move.san) ?? 0) + 1);
      this.next.set(before, moves);
      this.onLine.add(positionKey(chess.fen()));
    }
    const key = positionKey(chess.fen());
    // Keep the shortest name for a position reached by several lines (transpositions).
    const existing = this.named.get(key);
    if (!existing || op.pgn.length < existing.pgn.length) this.named.set(key, op);
  }

  lookupPosition(fen: string): NamedOpening | null {
    return this.named.get(positionKey(fen)) ?? null;
  }

  continuations(fen: string): BookContinuation[] {
    const moves = this.next.get(positionKey(fen));
    if (!moves) return [];
    const chess = new Chess(fen);
    return [...moves.entries()]
      .map(([san, weight]) => {
        const probe = new Chess(chess.fen());
        probe.move(san);
        const named = this.lookupPosition(probe.fen());
        return { san, weight, ...(named ? { name: named.name } : {}) };
      })
      .sort((a, b) => b.weight - a.weight);
  }

  /** Analyse a game given its verbose move history (chess.js Moves carry before/after FENs). */
  status(startFen: string, moves: Move[]): OpeningStatus {
    let opening = this.lookupPosition(startFen);
    let leftBook: OpeningStatus["leftBook"] = null;
    let inBook = this.onLine.has(positionKey(startFen));
    moves.forEach((m, i) => {
      const named = this.lookupPosition(m.after);
      if (named) opening = named;
      const nowInBook = this.onLine.has(positionKey(m.after));
      if (inBook && !nowInBook && !leftBook) {
        const fullMove = Number(m.before.split(" ")[5]) || Math.floor(i / 2) + 1;
        leftBook = { moveNumber: fullMove, color: m.color, san: m.san };
      }
      inBook = nowInBook;
    });
    const fen = moves.at(-1)?.after ?? startFen;
    return { opening, inBook, leftBook, continuations: inBook ? this.continuations(fen) : [] };
  }

  /** The book's main line from a position: follow the most common book move until the book runs out. */
  mainLine(fen: string, maxPlies = 10): string[] {
    const chess = new Chess(fen);
    const out: string[] = [];
    while (out.length < maxPlies) {
      const moves = this.next.get(positionKey(chess.fen()));
      if (!moves?.size) break;
      const [san] = [...moves.entries()].sort((a, b) => b[1] - a[1])[0];
      chess.move(san);
      out.push(san);
    }
    return out;
  }

  /** Pick a book move for the engine, favouring main lines. Null when out of book. */
  pickMove(fen: string): string | null {
    const all = this.continuations(fen);
    if (!all.length) return null;
    // Weight by how many named lines go through each move (a proxy for popularity),
    // and skip curiosities: the dataset names plenty of offbeat lines like 1.e4 a5.
    const top = all[0].weight;
    const options = all.filter((o) => o.weight >= top * 0.04);
    const weights = options.map((o) => o.weight);
    let r = Math.random() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < options.length; i++) {
      r -= weights[i];
      if (r <= 0) return options[i].san;
    }
    return options[0].san;
  }
}

/** Format an OpeningStatus as one or two lines of text for Claude. */
export function describeOpening(s: OpeningStatus, limit = 6): string {
  const name = s.opening ? `${s.opening.eco} ${s.opening.name} (${s.opening.pgn})` : "no named opening yet";
  if (s.inBook) {
    const cont = s.continuations
      .slice(0, limit)
      .map((c) => (c.name ? `${c.san} [${c.name}]` : c.san))
      .join(", ");
    return `Opening: ${name}. Still in book.${cont ? ` Book continuations: ${cont}` : " End of the known line."}`;
  }
  const left = s.leftBook
    ? ` Left book with ${s.leftBook.moveNumber}${s.leftBook.color === "w" ? "." : "..."}${s.leftBook.san}.`
    : "";
  return `Opening: ${name}. Out of book.${left}`;
}
