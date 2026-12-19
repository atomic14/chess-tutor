// Orchestrates a move: review the student's move, choose the engine's reply,
// gather position facts, and decide whether the coach (Claude) should be told.
import { Chess, type Color, type Move } from "chess.js";
import {
  describeLoose,
  describeThreat,
  findThreat,
  type LoosePiece,
  loosePieces,
  reviewMove,
  type Threat,
} from "./analysis.js";
import { type Analysis, chooseMove, findStockfish, formatWhiteScore, levelInfo, Stockfish } from "./engine.js";
import { Game, type Settings } from "./game.js";
import type { OpeningBook } from "./openings.js";

export interface CoachEvent {
  /** Text for Claude. */
  text: string;
  meta: Record<string, string>;
  /** Should this wake the coach, given the student's coaching mode? */
  notify: boolean;
}

const EVAL_DEPTH = 14;
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");

export class Tutor {
  readonly game: Game;
  private analysisCache: Analysis | null = null;
  private lock: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly book: OpeningBook,
    readonly engine: Stockfish | null,
  ) {
    this.game = new Game(book);
    this.game.engineName = engine ? "Stockfish" : "built-in (Stockfish not found)";
  }

  static async create(book: OpeningBook): Promise<Tutor> {
    const path = findStockfish();
    let engine: Stockfish | null = null;
    if (path) {
      engine = new Stockfish(path);
      await engine.init();
    }
    return new Tutor(book, engine);
  }

  /** One game action at a time (moves from the board, Claude's tools, takebacks). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  /** Engine analysis of a position (cached for the current position). */
  async analyse(fen = this.game.fen, multiPv = 1, depth = EVAL_DEPTH): Promise<Analysis | null> {
    if (!this.engine) return null;
    if (multiPv === 1 && depth === EVAL_DEPTH && this.analysisCache?.fen === fen) return this.analysisCache;
    const a = await this.engine.analyse(fen, { depth, multiPv });
    if (multiPv === 1 && depth === EVAL_DEPTH) this.analysisCache = a;
    return a;
  }

  private async refreshEval() {
    if (this.game.isGameOver) {
      const c = new Chess(this.game.fen);
      this.game.evalText = c.isCheckmate() ? (c.turn() === "w" ? "0-1" : "1-0") : "½-½";
      return;
    }
    const a = await this.analyse();
    this.game.evalText = a?.lines[0] ? formatWhiteScore(a.lines[0].score, a.fen) : null;
    if (this.game.evalText) this.game.evalByFen.set(this.game.fen, this.game.evalText);
  }

  async threat(): Promise<Threat | null> {
    const a = await this.analyse();
    return this.engine && a ? findThreat(this.engine, this.game.fen, a) : null;
  }

  // ---- game actions -----------------------------------------------------------

  newGame(color: Color, fen?: string): Promise<CoachEvent> {
    return this.exclusive(async () => {
      this.game.newGame(color, fen);
      let reply: Move | null = null;
      if (!this.game.isGameOver && !this.game.isPlayersTurn) reply = await this.engineReply();
      await this.refreshEval();
      this.game.bump();
      const lines = [
        `New game. Student plays ${SIDE(color)}. Engine strength: level ${this.game.settings.level} (${levelInfo(this.game.settings.level).label}).`,
      ];
      if (reply) lines.push(`Engine opened with ${reply.san}.`);
      lines.push("", this.game.describe());
      return { text: lines.join("\n"), meta: { event: "new_game" }, notify: this.game.settings.coachMode !== "ask" };
    });
  }

  playerMove(from: string, to: string, promotion = "q"): Promise<CoachEvent> {
    return this.exclusive(async () => {
      const g = this.game;
      if (g.isGameOver) throw new Error("The game is over. Start a new game.");
      if (!g.isPlayersTurn) throw new Error("It's not your turn.");
      const before = await this.analyse();
      const wasInBook = g.openingStatus().inBook;
      const plyIndex = g.plyCount;
      const moveNo = Math.floor(plyIndex / 2) + 1;
      const played = g.applyMove({ from, to, promotion });
      const inBook = g.openingStatus().inBook;

      g.review = null;
      if (before) {
        const after = g.isGameOver ? null : await this.analyse();
        if (after) {
          g.review = reviewMove(played.san, played.lan, before, after, inBook);
          g.quality[plyIndex] = g.review.classification;
          g.lossCp[plyIndex] = g.review.cpLoss;
          g.evalByFen.set(after.fen, g.review.evalAfter);
        }
      }

      const reply = g.isGameOver ? null : await this.engineReply();
      await this.refreshEval();
      const loose = loosePieces(g.fen);
      const threat = g.isPlayersTurn ? await this.threat() : null;
      g.bump();

      const justLeftBook = wasInBook && !g.openingStatus().inBook;
      return this.moveEvent(moveNo, played, reply, loose, threat, justLeftBook);
    });
  }

  /** Take back the student's last move (and the engine's reply). */
  takeback(): Promise<CoachEvent> {
    return this.rewind(this.game.takebackPly(), "takeback");
  }

  /**
   * Rewind to just after `ply` half-moves and continue from there.
   * If that leaves the engine to move, it plays (possibly a different move than before).
   */
  rewind(ply: number, kind: "rewind" | "takeback" = "rewind"): Promise<CoachEvent> {
    return this.exclusive(async () => {
      const g = this.game;
      const undone = g.rewindTo(ply);
      let reply: Move | null = null;
      // e.g. rewinding to a position where it's the engine's move, or taking back
      // the engine's first move when playing Black: let it move again
      if (!g.isGameOver && !g.isPlayersTurn) reply = await this.engineReply();
      await this.refreshEval();
      g.bump();
      const lines = [
        undone.length
          ? `Student ${kind === "takeback" ? "took back" : "rewound the game, undoing"} ${undone.join(" ")} to try again.`
          : "Nothing to undo.",
      ];
      if (reply) lines.push(`Engine (to move) played ${reply.san}.`);
      lines.push("", g.describe());
      return {
        text: lines.join("\n"),
        meta: { event: kind },
        notify: undone.length > 0 && g.settings.coachMode !== "ask",
      };
    });
  }

  updateSettings(s: Partial<Settings>) {
    this.game.updateSettings(s);
  }

  // ---- engine move --------------------------------------------------------------

  private async engineReply(): Promise<Move> {
    const g = this.game;
    const book = g.book.pickMove(g.fen);
    if (book) return g.applyMove(book);
    if (this.engine) {
      const level = levelInfo(g.settings.level);
      const a = await this.engine.analyse(g.fen, { depth: level.depth, multiPv: level.multiPv });
      const choice = chooseMove(a, level);
      return g.applyMove({ from: choice.uci.slice(0, 2), to: choice.uci.slice(2, 4), promotion: choice.uci[4] });
    }
    return g.applyMove(fallbackMove(g.fen));
  }

  // ---- what to tell the coach ---------------------------------------------------

  private moveEvent(
    moveNo: number,
    played: Move,
    reply: Move | null,
    loose: LoosePiece[],
    threat: Threat | null,
    justLeftBook: boolean,
  ): CoachEvent {
    const g = this.game;
    const r = g.review;
    const dots = played.color === "w" ? "." : "...";
    const lines: string[] = [];
    if (r) {
      const verdict =
        r.classification === "book"
          ? "a book move"
          : r.classification === "best"
            ? "the engine's top choice"
            : r.classification === "good"
              ? `good (best was ${r.bestSan})`
              : `${r.classification.toUpperCase()}: lost about ${(r.cpLoss / 100).toFixed(1)} pawns of value. Best was ${r.bestSan} (line: ${r.bestLine.join(" ")})`;
      lines.push(
        `Student played ${moveNo}${dots}${played.san}: ${verdict}. Eval ${r.evalBefore} -> ${r.evalAfter} (White's view).`,
      );
    } else {
      lines.push(`Student played ${moveNo}${dots}${played.san}.`);
    }
    if (reply) lines.push(`Engine replied ${reply.san}.`);
    const studentLoose = loose.filter((p) => p.color === g.playerColor);
    const engineLoose = loose.filter((p) => p.color !== g.playerColor);
    if (loose.length) lines.push(`Hanging pieces now: ${describeLoose(loose)}`);
    if (threat) lines.push(`Threat check: ${describeThreat(threat)}`);
    lines.push("", g.describe());

    const important =
      g.isGameOver ||
      (r !== null && ["inaccuracy", "mistake", "blunder"].includes(r.classification)) ||
      studentLoose.length > 0 ||
      (engineLoose.length > 0 && g.isPlayersTurn) || // a free piece to spot
      (threat !== null && threat.gainCp >= 150) ||
      justLeftBook;
    const mode = g.settings.coachMode;
    return {
      text: lines.join("\n"),
      meta: { event: "move", move: played.san, ...(r ? { quality: r.classification } : {}) },
      notify: mode === "every" || (mode === "mistakes" && important),
    };
  }
}

/** Without Stockfish: a weak one-ply move (prefers free captures and mates). */
function fallbackMove(fen: string): string {
  const VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const chess = new Chess(fen);
  let best: string[] = [],
    bestScore = -Infinity;
  for (const m of chess.moves({ verbose: true })) {
    const probe = new Chess(fen);
    probe.move(m);
    let score = Math.random() * 0.8;
    if (probe.isCheckmate()) score += 1000;
    if (m.captured) score += VALUE[m.captured];
    if (probe.isAttacked(m.to, probe.turn())) score -= VALUE[m.piece];
    if (score > bestScore) {
      bestScore = score;
      best = [m.san];
    } else if (score === bestScore) best.push(m.san);
  }
  return best[Math.floor(Math.random() * best.length)];
}
