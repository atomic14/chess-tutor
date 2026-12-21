// Orchestrates a move: review the student's move, choose the engine's reply,
// gather position facts, and decide whether the coach (Claude) should be told.
import { Chess, type Color, type Move } from "chess.js";
import {
  describeLoose,
  describeLoss,
  describeThreat,
  findThreat,
  type LoosePiece,
  loosePieces,
  reviewMove,
  type Threat,
  winPct,
} from "./analysis.js";
import {
  type Analysis,
  choiceWeights,
  chooseMove,
  findStockfish,
  formatWhiteScore,
  levelInfo,
  Stockfish,
} from "./engine.js";
import { Game, type Settings, type Waiting } from "./game.js";
import type { OpeningBook } from "./openings.js";
import { Profile } from "./profile.js";
import { describeEffect, describePins, findPins, lineTactics, moveEffect } from "./tactics.js";

export interface CoachEvent {
  /** Text for Claude. */
  text: string;
  meta: Record<string, string>;
  /** Should this wake the coach, given the student's coaching mode? */
  notify: boolean;
}

const EVAL_DEPTH = 14;
const BAD = ["inaccuracy", "mistake", "blunder"];
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");

export class Tutor {
  readonly game: Game;
  private analysisCache: Analysis | null = null;
  readonly profile = new Profile();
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
    const c = this.analysisCache;
    if (depth === EVAL_DEPTH && c?.fen === fen && c.lines.length >= Math.min(multiPv, new Chess(fen).moves().length))
      return { ...c, lines: c.lines.slice(0, multiPv) };
    const a = await this.engine.analyse(fen, { depth, multiPv });
    if (depth === EVAL_DEPTH) this.analysisCache = a;
    return a;
  }

  private async refreshEval() {
    if (this.game.isGameOver) {
      const c = new Chess(this.game.fen);
      this.game.evalText = c.isCheckmate() ? (c.turn() === "w" ? "0-1" : "1-0") : "½-½";
      const won = c.isCheckmate() && c.turn() !== this.game.playerColor;
      this.profile.finishGame(this.game.gameId, c.isCheckmate() ? (won ? "won" : "lost") : "drawn");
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
      this.profile.startGame({ id: this.game.gameId, color, level: this.game.settings.level });
      let reply: Move | null = null;
      if (!this.game.isGameOver && !this.game.isPlayersTurn) reply = await this.engineReply();
      const critical = await this.critical();
      await this.refreshEval();
      this.game.bump();
      const lines = [
        `New game. Student plays ${SIDE(color)}. Engine strength: level ${this.game.settings.level} (${levelInfo(this.game.settings.level).label}).`,
      ];
      if (reply) lines.push(`Engine opened with ${reply.san}.`);
      if (critical) lines.push(critical);
      const patterns = this.profile.summary(10, this.game.gameId);
      if (patterns)
        lines.push(
          "",
          patterns,
          "When one of these patterns comes up in this game, a short reminder that it's a habit of theirs helps (once, not every move).",
        );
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
        const after = g.isGameOver
          ? { fen: g.fen, result: new Chess(g.fen).isCheckmate() ? ("checkmate" as const) : ("draw" as const) }
          : await this.analyse();
        if (after) {
          g.review = reviewMove(played.san, played.lan, before, after, inBook);
          g.quality[plyIndex] = g.review.classification;
          g.lossCp[plyIndex] = g.review.cpLoss;
          g.reviews[plyIndex] = g.review;
          if (BAD.includes(g.review.classification))
            this.profile.recordMistake({
              game: g.gameId,
              move: `${moveNo}${played.color === "w" ? "." : "..."}${played.san}`,
              classification: g.review.classification,
              motifs: g.review.motifs,
              missed: g.review.missed,
              best: g.review.bestSan,
            });
          g.evalByFen.set(after.fen, g.review.evalAfter);
        }
      }

      // Should the opponent wait so the coach can comment on this move first?
      const mode = g.settings.coachMode;
      // Judged by the engine's review: a "hanging" piece can be fine (gambits, opening pawns).
      // Without an engine, fall back to whether the move left a piece hanging.
      const mistake = g.review
        ? BAD.includes(g.review.classification)
        : loosePieces(g.fen).some((p) => p.color === g.playerColor);
      if (!g.isGameOver && (mode === "step" || ((mode === "turn" || mode === "mistakes") && mistake))) {
        g.waiting = { reason: mistake ? "mistake" : "step", afterCoachId: g.lastCoachId };
        const extra = mistake ? await this.punishChance() : [];
        await this.refreshEval();
        g.bump();
        return this.moveEvent(moveNo, played, null, loosePieces(g.fen), null, wasInBook && !inBook, g.waiting, extra);
      }

      const replyFen = g.fen;
      const reply = g.isGameOver ? null : await this.engineReply();
      const extra = reply ? [`What the reply does: ${describeEffect(moveEffect(replyFen, reply.san, played))}.`] : [];
      const critical = await this.critical();
      if (critical) extra.push(critical);
      await this.refreshEval();
      const loose = loosePieces(g.fen);
      const threat = g.isPlayersTurn ? await this.threat() : null;
      g.bump();

      const justLeftBook = wasInBook && !g.openingStatus().inBook;
      return this.moveEvent(moveNo, played, reply, loose, threat, justLeftBook, null, extra, critical !== null);
    });
  }

  /** The opponent was waiting for the coach: let it play its reply now. */
  continue(): Promise<CoachEvent> {
    return this.exclusive(async () => {
      const g = this.game;
      if (!g.waiting) throw new Error("The opponent isn't waiting.");
      const wasInBook = g.openingStatus().inBook;
      g.waiting = null;
      const replyFen = g.fen;
      const reply = await this.engineReply();
      const critical = await this.critical();
      await this.refreshEval();
      const loose = loosePieces(g.fen);
      const threat = g.isPlayersTurn ? await this.threat() : null;
      g.bump();

      const moveNo = Math.floor((g.plyCount - 1) / 2) + 1;
      const lines = [
        `Student chose to continue. Engine replied ${moveNo}${reply.color === "w" ? "." : "..."}${reply.san}.`,
        `What the reply does: ${describeEffect(moveEffect(replyFen, reply.san, g.moveBack(1)))}.`,
      ];
      if (critical) lines.push(critical);
      if (loose.length) lines.push(`Hanging pieces now: ${describeLoose(loose)}`);
      const pins = findPins(g.fen);
      if (pins.length) lines.push(`Pins: ${describePins(pins)}`);
      if (threat) lines.push(`Threat check: ${describeThreat(threat)}`);
      lines.push("", g.describe());
      const justLeftBook = wasInBook && !g.openingStatus().inBook;
      const mode = g.settings.coachMode;
      return {
        text: lines.join("\n"),
        meta: { event: "opponent_move", move: reply.san },
        notify:
          mode === "step" || (mode !== "ask" && (critical !== null || this.important(loose, threat, justLeftBook))),
      };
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
      const critical = undone.length ? await this.critical() : null;
      await this.refreshEval();
      g.bump();
      const lines = [
        undone.length
          ? `Student ${kind === "takeback" ? "took back" : "rewound the game, undoing"} ${undone.join(" ")} to try again.`
          : "Nothing to undo.",
      ];
      if (reply) lines.push(`Engine (to move) played ${reply.san}.`);
      if (critical) lines.push(critical);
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

  // ---- coaching facts --------------------------------------------------------------

  /**
   * On the student's turn: is this a moment where only one move holds, or a mate is there to find?
   * Null when several moves are fine, which is most of the time.
   */
  private async critical(): Promise<string | null> {
    const g = this.game;
    if (!this.engine || !g.isPlayersTurn || new Chess(g.fen).moves().length < 2) return null;
    const a = await this.analyse(g.fen, 3);
    if (!a || a.lines.length < 2) return null;
    const [l0, l1] = a.lines;
    const fmt = (s: typeof l0.score) => formatWhiteScore(s, a.fen);
    if (l0.score.mate !== null && l0.score.mate > 0) {
      // Several ways to mate: only worth a word if one of them is mate in 1.
      if (l1.score.mate !== null && l1.score.mate > 0 && l0.score.mate > 1) return null;
      return `Critical moment: the student has a forced mate in ${l0.score.mate}, starting ${l0.san}. Don't give it away; a nudge to look at checks suits.`;
    }
    if (l0.score.mate !== null && l0.score.mate < 0) return null; // lost whatever they play
    const only =
      winPct(l0.score.cp) - winPct(l1.score.cp) >= 15 || (l1.score.cp < 300 && l0.score.cp - l1.score.cp >= 200);
    if (!only) return null;
    const afterSecond = new Chess(a.fen);
    const second = afterSecond.move(l1.san);
    const why = lineTactics(afterSecond.fen(), l1.pv.slice(1), second);
    return `Critical moment: only ${l0.san} keeps the position (${fmt(l0.score)}); the next best, ${l1.san}, gives ${fmt(l1.score)}${why ? ` (after it, ${why.text})` : ""}. Don't reveal the move; if you comment, warn that this move needs care and point at what's under pressure.`;
  }

  /**
   * While the opponent waits after a mistake: how likely is it, at the current level, to find a
   * reply that punishes it? Makes "take back or continue" an honest choice.
   */
  private async punishChance(): Promise<string[]> {
    const g = this.game;
    const r = g.review;
    if (!this.engine || !r || g.isGameOver) return [];
    if (g.book.continuations(g.fen).length) return ["The opponent is still in its opening book here."];
    const now = await this.analyse();
    if (!now?.lines[0]) return [];
    const level = levelInfo(g.settings.level);
    const a = await this.engine.analyse(g.fen, { depth: level.depth, multiPv: level.multiPv });
    const w = choiceWeights(a, level);
    // A reply punishes the mistake if it keeps at least half of what the student gave away.
    const threshold = now.lines[0].score.cp - r.cpLoss / 2;
    let p = 0;
    let alt: { san: string; w: number } | null = null;
    a.lines.forEach((l, i) => {
      if (l.score.cp >= threshold) p += w[i];
      else if (!alt || w[i] > alt.w) alt = { san: l.san, w: w[i] };
    });
    const pct = Math.round(p * 100);
    const altText = alt && pct < 95 ? ` (otherwise it would most likely play ${(alt as { san: string }).san})` : "";
    return [
      `At level ${level.level} (${level.label}) the opponent finds a reply that punishes this ${pct >= 95 ? "almost every time" : `about ${pct}% of the time`}${altText}. If it's likely to be missed, you can say so: continuing is a real option, but the student should know the risk.`,
    ];
  }

  /** "What if I play X?": the verdict, the opponent's best answer, and what's left loose. Doesn't change the game. */
  async tryMove(move: string, fen = this.game.fen): Promise<string> {
    const c = new Chess(fen);
    let m: Move;
    try {
      m = c.move(move);
    } catch {
      throw new Error(`${move} isn't legal here. Legal moves: ${new Chess(fen).moves().join(", ")}`);
    }
    const lines = [describeEffect(moveEffect(fen, move))];
    const mover = m.color;
    if (this.engine) {
      const before =
        fen === this.game.fen ? await this.analyse() : await this.engine.analyse(fen, { depth: EVAL_DEPTH });
      const after = c.isGameOver()
        ? { fen: c.fen(), result: c.isCheckmate() ? ("checkmate" as const) : ("draw" as const) }
        : await this.engine.analyse(c.fen(), { depth: EVAL_DEPTH });
      if (before) {
        const r = reviewMove(m.san, m.lan, before, after, false);
        lines.push(
          `Verdict: ${r.classification}${BAD.includes(r.classification) ? `, ${describeLoss(r)}` : ""}. Eval ${r.evalBefore} -> ${r.evalAfter} (White's view). Engine's best here: ${r.bestSan} (${r.bestLine.join(" ")}).`,
        );
        if (r.replyLine.length) {
          const t = lineTactics(c.fen(), r.replyLine, m);
          lines.push(`Opponent's best answer: ${r.replyLine.join(" ")}${t ? `. ${t.text}` : ""}.`);
        }
      }
    }
    const loose = loosePieces(c.fen()).filter((p) => p.color === mover);
    lines.push(
      loose.length ? `Left loose by the mover: ${describeLoose(loose)}` : "Nothing of the mover's is left hanging.",
    );
    const pins = findPins(c.fen()).filter((p) => p.color === mover);
    if (pins.length) lines.push(`Pins against the mover: ${describePins(pins)}`);
    return lines.join("\n");
  }

  /** The student's game so far: how they played, the turning points and the tactics behind them. */
  reviewGame(): string {
    const g = this.game;
    const snap = g.snapshot();
    const reviewed = g.reviews.map((r, i) => (r ? { ply: i, r } : null)).filter((x) => x !== null);
    if (!reviewed.length) return "No reviewed moves yet.";
    const counts = new Map<string, number>();
    for (const { r } of reviewed) counts.set(r.classification, (counts.get(r.classification) ?? 0) + 1);
    const order = ["book", "best", "good", "inaccuracy", "mistake", "blunder"];
    const lines = [
      `${snap.status} Student plays ${SIDE(g.playerColor)}, ${reviewed.length} moves reviewed: ${order
        .filter((k) => counts.get(k))
        .map((k) => `${counts.get(k)} ${k}`)
        .join(", ")}.`,
    ];
    const label = (ply: number, san: string) => g.moveLabel(ply, san);
    const describe = (ply: number, r: (typeof reviewed)[number]["r"]) =>
      `${label(ply, r.san)} (${r.classification}, ${r.evalBefore} -> ${r.evalAfter}): ${describeLoss(r)}. Best was ${r.bestSan}.${r.refutation ? ` It allowed ${r.refutation}.` : ""}${r.missed.length ? ` The best move had: ${r.missed.join(", ")}.` : ""}`;
    const bad = reviewed.filter(({ r }) => BAD.includes(r.classification));
    const turning = [...bad]
      .sort((a, b) => b.r.winPctLoss - a.r.winPctLoss || b.r.cpLoss - a.r.cpLoss)
      .slice(0, 5)
      .sort((a, b) => a.ply - b.ply);
    lines.push(
      "",
      turning.length
        ? "Turning points (the student's costliest moves, in order):"
        : "No inaccuracies or worse in the moves that stand.",
    );
    for (const { ply, r } of turning) lines.push(`- ${describe(ply, r)}`);
    if (g.retried.length) {
      lines.push("", "Taken back and retried (the student made these, then fixed them):");
      for (const { ply, review } of g.retried) lines.push(`- ${describe(ply, review)}`);
    }
    const tally = new Map<string, number>();
    for (const r of [...bad.map((x) => x.r), ...g.retried.map((x) => x.review)])
      for (const m of new Set([...r.motifs, ...r.missed.map((x) => `missed ${x}`)]))
        tally.set(m, (tally.get(m) ?? 0) + 1);
    if (tally.size)
      lines.push(
        "",
        `Themes this game: ${[...tally.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([m, n]) => `${m} x${n}`)
          .join(", ")}.`,
      );
    const trend = snap.plies
      .map((p, i) => ({ i, p }))
      .filter(({ i, p }) => p.eval && (i % 10 === 9 || i === snap.plies.length - 1))
      .map(({ i, p }) => `${label(i, p.san)} ${p.eval}`);
    if (trend.length) lines.push("", `Evaluation along the way (White's view): ${trend.join(", ")}.`);
    const patterns = this.profile.summary(10);
    if (patterns) lines.push("", patterns);
    return lines.join("\n");
  }

  // ---- what to tell the coach ---------------------------------------------------

  /** Worth waking the coach for after the opponent's move, in "mistakes" mode. */
  private important(loose: LoosePiece[], threat: Threat | null, justLeftBook: boolean): boolean {
    const g = this.game;
    return (
      g.isGameOver ||
      loose.some((p) => p.color === g.playerColor) ||
      (loose.some((p) => p.color !== g.playerColor) && g.isPlayersTurn) || // a free piece to spot
      (threat !== null && threat.gainCp >= 150) ||
      justLeftBook
    );
  }

  private moveEvent(
    moveNo: number,
    played: Move,
    reply: Move | null,
    loose: LoosePiece[],
    threat: Threat | null,
    justLeftBook: boolean,
    waiting: Waiting | null = null,
    extra: string[] = [],
    critical = false,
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
              : `${r.classification.toUpperCase()}: ${describeLoss(r)}. Best was ${r.bestSan} (line: ${r.bestLine.join(" ")})`;
      lines.push(
        `Student played ${moveNo}${dots}${played.san}: ${verdict}. Eval ${r.evalBefore} -> ${r.evalAfter} (White's view).`,
      );
    } else {
      lines.push(`Student played ${moveNo}${dots}${played.san}.`);
    }
    if (reply) lines.push(`Engine replied ${reply.san}.`);
    if (waiting?.reason === "mistake") {
      lines.push(
        "The engine has NOT replied yet: it is waiting so you can explain this move first. The board is offering the student Take back or Continue. Explain the problem (hint at what it allows rather than giving the answer) and suggest taking it back. Don't reveal the engine's reply.",
      );
      if (r?.replyLine.length)
        lines.push(
          `For you, not the student: the opponent's best answer is ${r.replyLine[0]} (line: ${r.replyLine.join(" ")}).${r.refutation ? ` What it does: ${r.refutation}.` : ""} Base your hint on this rather than guessing what goes wrong.`,
        );
    } else if (waiting) {
      lines.push(
        "Step-by-step mode: the engine has NOT replied yet. Comment on this move only; the board continues once your comment has been read, and you'll get an opponent_move event for the reply.",
      );
    }
    const studentLoose = loose.filter((p) => p.color === g.playerColor);
    const engineLoose = loose.filter((p) => p.color !== g.playerColor);
    if (r && BAD.includes(r.classification) && r.missed.length)
      lines.push(`The best move ${r.bestSan} had: ${r.missed.join(", ")}.`);
    lines.push(...extra);
    if (loose.length) lines.push(`Hanging pieces now: ${describeLoose(loose)}`);
    const pins = findPins(g.fen);
    if (pins.length) lines.push(`Pins: ${describePins(pins)}`);
    if (threat) lines.push(`Threat check: ${describeThreat(threat)}`);
    lines.push("", g.describe());

    const important =
      critical ||
      (r !== null && BAD.includes(r.classification)) ||
      studentLoose.length > 0 ||
      (engineLoose.length > 0 && g.isPlayersTurn) || // a free piece to spot
      this.important([], threat, justLeftBook);
    const mode = g.settings.coachMode;
    return {
      text: lines.join("\n"),
      meta: {
        event: "move",
        move: played.san,
        ...(r ? { quality: r.classification } : {}),
        ...(waiting ? { waiting: waiting.reason } : {}),
      },
      notify: waiting !== null || mode === "turn" || (mode === "mistakes" && important),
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
