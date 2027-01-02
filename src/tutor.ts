// Orchestrates a move: review the student's move, choose the engine's reply,
// gather position facts, and decide whether the coach (Claude) should be told.
import { Chess, type Color, type Move, type Square } from "chess.js";
import {
  describeLoose,
  describeLoss,
  describeThreat,
  findThreat,
  LINE_PLIES,
  type LoosePiece,
  loosePieces,
  type MoveClass,
  type MoveReview,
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
import { Game, type Settings, type Unsure, type Waiting } from "./game.js";
import { buildLine, type Explored, type ShownLine, trimToQuiet } from "./lines.js";
import type { OpeningBook } from "./openings.js";
import { Profile } from "./profile.js";
import { readStrategy } from "./strategy.js";
import { describeEffect, describePins, findPins, lineTactics, type MoveEffect, moveEffect } from "./tactics.js";

export interface CoachEvent {
  /** Text for Claude. */
  text: string;
  meta: Record<string, string>;
  /** Should this wake the coach, given the student's coaching mode? */
  notify: boolean;
  /** After a mistake: what it allows, to go with the explanation if the student has taken the move back by then. */
  line?: ShownLine;
}

const EVAL_DEPTH = 14;
/** Candidate moves worked out for the coach on each of the student's turns. */
const OPTIONS = 5;
/** Captures and checks outside those candidates that are checked too, and how bad one must be to mention (centipawns). */
const TEMPTING = { max: 3, depth: 12, minLoss: 150 };
/** Every other legal move gets a quick look, so the coach never has to guess about one it mentions. */
const SWEEP = { depth: 8, fine: 50, worse: 150 };
/** Bad moves named as wrong answers the coach's question must not invite: how many, and how bad (win chance, or centipawns). */
const WRONG_ANSWERS = { max: 6, maxPerPiece: 3, minChances: 8, minLoss: 100, minLossWhenWinning: 300, winning: 500 };
/** A threat worth this many centipawns needs dealing with now. */
const SERIOUS = 150;
const BAD = ["inaccuracy", "mistake", "blunder"];
const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");

/** A draw is only agreed once there has been a real game, and never by an opponent that stands better (centipawns). */
const DRAW = { fromMove: 15, maxEdge: 50 };

/** What the student tried in What if?, and whether they were shown the answer. */
function describeTries(u: Unsure): string {
  const tried = u.tried.map((t) => `${t.san} (${t.quality}${BAD.includes(t.quality) ? `: ${t.verdict}` : ""})`);
  return [
    ...(tried.length ? [`tried ${tried.join(", ")}`] : []),
    ...(u.clues && !u.revealed
      ? [`asked for ${u.clues === 1 ? "a clue about what to look for" : "clues, up to which piece to move"}`]
      : []),
    ...(u.revealed ? [`pressed Reveal best, which showed ${u.revealed}`] : []),
  ].join(" and ");
}

/** How good the first move they thought of was; null if they were shown it. */
function firstIdea(u: Unsure): MoveClass | undefined {
  const first = u.tried[0];
  return first && first.san !== u.revealed ? first.quality : undefined;
}

/** How much to give away, by how often the student has already missed it or asked. */
function hintStep(n: number): string {
  const step = Math.min(Math.max(n, 1), 3);
  const how = [
    "ask one question that points at the idea, without naming the move or the piece to move",
    "be more specific than before: name the piece or the area of the board that matters and highlight it, but not the move",
    "stop hinting and show it: say what the best move is and why it works, and attach the line (coach_say's lines) so they can watch it",
  ][step - 1];
  return `Hint step ${step} of 3: ${how}.`;
}

export class Tutor {
  readonly game: Game;
  private analysisCache: Analysis | null = null;
  readonly profile = new Profile();
  /** The best move a clue was about, by position, so that Reveal best shows the same one. */
  private clueMoves = new Map<string, string>();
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
      const result = this.game.result;
      this.game.evalText = result;
      const won = result === (this.game.playerColor === "w" ? "1-0" : "0-1");
      this.profile.finishGame(this.game.gameId, result === "½-½" ? "drawn" : won ? "won" : "lost");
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
      const unsure = g.unsure.get(g.fen);
      const decidedFen = g.fen;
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

      // Using What if? first means they didn't know what to play: worth telling the coach, and remembering.
      const doubt = unsure && !unsure.told ? this.noteChoice(unsure, decidedFen, plyIndex, played.san) : null;
      const withDoubt = (e: CoachEvent): CoachEvent => (doubt ? { ...e, meta: { ...e.meta, unsure: "yes" } } : e);

      // Should the opponent wait so the coach can comment on this move first?
      const mode = g.settings.coachMode;
      // Judged by the engine's review: a "hanging" piece can be fine (gambits, opening pawns).
      // Without an engine, fall back to whether the move left a piece hanging.
      const mistake = g.review
        ? BAD.includes(g.review.classification)
        : loosePieces(g.fen).some((p) => p.color === g.playerColor);
      if (!g.isGameOver && (mode === "step" || (mode !== "ask" && mistake))) {
        g.waiting = { reason: mistake ? "mistake" : "step", afterCoachId: g.lastCoachId };
        if (mistake && g.review) {
          const { replyLine, bestLine } = g.review;
          if (replyLine.length)
            g.waiting.allows = buildLine(g.fen, trimToQuiet(replyLine), "What this allows", g.playerColor);
          g.waiting.better = buildLine(g.fenAt(plyIndex), trimToQuiet(bestLine), "A better move", g.playerColor);
        }
        const extra = mistake ? await this.punishChance() : [];
        if (doubt) extra.push(doubt);
        if (mistake) {
          const tries = g.badTries(g.fenAt(plyIndex)) + 1;
          if (tries > 1) extra.push(`This is the student's bad try number ${tries} in this position.`);
          extra.push(hintStep(tries));
        }
        await this.refreshEval();
        g.bump();
        const allows = g.waiting.allows;
        return {
          ...withDoubt(
            this.moveEvent(moveNo, played, null, loosePieces(g.fen), null, wasInBook && !inBook, g.waiting, extra),
          ),
          ...(allows ? { line: { ...allows, title: `Why ${played.san} doesn't work` } } : {}),
        };
      }

      const replyFen = g.fen;
      const reply = g.isGameOver ? null : await this.engineReply();
      const extra = reply ? [`What the reply does: ${describeEffect(moveEffect(replyFen, reply.san, played))}.`] : [];
      if (doubt) extra.push(doubt);
      const critical = await this.critical();
      if (critical) extra.push(critical);
      const options = await this.options();
      if (options) extra.push(options);
      await this.refreshEval();
      const loose = loosePieces(g.fen);
      const threat = g.isPlayersTurn ? await this.threat() : null;
      const plan = this.planRequest(critical, threat);
      if (plan) extra.push(plan);
      if (mode === "best" && g.review && !g.isGameOver) this.sayBest(plyIndex, g.review);
      else g.bump();

      const justLeftBook = wasInBook && !g.openingStatus().inBook;
      const speakUp = critical !== null || doubt !== null;
      const event = withDoubt(this.moveEvent(moveNo, played, reply, loose, threat, justLeftBook, null, extra, speakUp));
      const calm = this.calm(critical, loose, threat);
      return {
        ...event,
        meta: { ...event.meta, ...(plan ? { plan: "needed" } : {}), ...(calm ? { calm: "yes" } : {}) },
      };
    });
  }

  /** The student has played in a position they explored first: record it, and put it in words for the coach. */
  private noteChoice(u: Unsure, fen: string, ply: number, san: string): string {
    const g = this.game;
    const r = g.reviews[ply];
    u.told = true;
    if (r) {
      u.played = { ply, san, quality: r.classification, best: r.bestSan };
      this.profile.recordUnsure({
        game: g.gameId,
        move: g.moveLabel(ply, san),
        fen,
        phase: readStrategy(fen).phase,
        tried: u.tried.map((t) => t.san),
        ...(firstIdea(u) ? { first: firstIdea(u) } : {}),
        revealed: u.revealed !== null,
        classification: r.classification,
        best: r.bestSan,
      });
    }
    return `The student wasn't sure what to play here. Before ${san} they used What if? and ${describeTries(u)}.`;
  }

  /** What they've tried so far in the position they're choosing in, for a hint or a question; null if nothing. */
  triesSoFar(): string | null {
    const fen = this.game.decisionFen;
    const u = fen ? this.game.unsure.get(fen) : undefined;
    return u ? `The student isn't sure what to play: in What if? they have ${describeTries(u)}.` : null;
  }

  /** "Best move after mine" mode: the board says it straight away, without waiting for the coach. */
  private sayBest(ply: number, r: MoveReview) {
    const g = this.game;
    if (r.classification === "book") return g.say(`${r.san} is a book move.`);
    if (r.classification === "best") return g.say(`${r.san} is the best move. You found it!`);
    const line = buildLine(g.fenAt(ply), trimToQuiet(r.bestLine), `Show me ${r.bestSan}`, g.playerColor);
    g.say(`${r.san} is fine. Best was ${r.bestSan}.`, undefined, undefined, [line]);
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
      const options = await this.options();
      if (options) lines.push(options);
      if (loose.length) lines.push(`Hanging pieces now: ${describeLoose(loose)}`);
      const pins = findPins(g.fen);
      if (pins.length) lines.push(`Pins: ${describePins(pins)}`);
      if (threat) lines.push(`Threat check: ${describeThreat(threat)}`);
      const plan = this.planRequest(critical, threat);
      if (plan) lines.push(plan);
      lines.push("", g.describe());
      const justLeftBook = wasInBook && !g.openingStatus().inBook;
      const mode = g.settings.coachMode;
      return {
        text: lines.join("\n"),
        meta: {
          event: "opponent_move",
          move: reply.san,
          ...(plan ? { plan: "needed" } : {}),
          ...(this.calm(critical, loose, threat) ? { calm: "yes" } : {}),
        },
        notify:
          mode === "step" ||
          (mode === "best" && g.isGameOver) ||
          (mode !== "ask" && mode !== "best" && (critical !== null || this.important(loose, threat, justLeftBook))),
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
      const options = undone.length ? await this.options() : null;
      await this.refreshEval();
      g.bump();
      const lines = [
        undone.length
          ? `Student ${kind === "takeback" ? "took back" : "rewound the game, undoing"} ${undone.join(" ")} to try again.`
          : "Nothing to undo.",
      ];
      if (reply) lines.push(`Engine (to move) played ${reply.san}.`);
      if (critical) lines.push(critical);
      const tries = g.badTries(g.fen);
      if (tries) lines.push(`Bad tries so far in this position: ${tries}. ${hintStep(tries)}`);
      if (options) lines.push(options);
      lines.push("", g.describe());
      return {
        text: lines.join("\n"),
        meta: { event: kind },
        notify: undone.length > 0 && g.settings.coachMode !== "ask",
      };
    });
  }

  /**
   * The student offers a draw. Null if the opponent declines and the game goes on: it's early,
   * or the opponent stands better.
   */
  offerDraw(): Promise<CoachEvent | null> {
    return this.exclusive(async () => {
      const g = this.game;
      if (!g.isPlayersTurn) throw new Error("You can offer a draw on your own turn.");
      if (Number(g.fen.split(" ")[5]) < DRAW.fromMove) return null;
      const a = await this.analyse();
      if (a?.lines[0] && a.lines[0].score.cp < -DRAW.maxEdge) return null;
      return this.endEarly("agreed", "The student offered a draw and the opponent accepted.");
    });
  }

  resign(): Promise<CoachEvent> {
    return this.exclusive(() => this.endEarly("resigned", "The student resigned."));
  }

  private async endEarly(how: "agreed" | "resigned", what: string): Promise<CoachEvent> {
    const g = this.game;
    const before = g.evalText;
    g.end(how);
    await this.refreshEval();
    g.bump();
    return {
      text: [
        what,
        ...(before
          ? [
              `Evaluation when they stopped (White's view): ${before}. If the position was better for them than they seem to have thought, say so kindly.`,
            ]
          : []),
        "",
        g.describe(),
      ].join("\n"),
      meta: { event: "game_over" },
      notify: g.settings.coachMode !== "ask",
    };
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
    const a = await this.analyse(g.fen, OPTIONS);
    if (!a || a.lines.length < 2) return null;
    const [l0, l1] = a.lines;
    const fmt = (s: typeof l0.score) => formatWhiteScore(s, a.fen);
    if (l0.score.mate !== null && l0.score.mate > 0) {
      if (g.settings.thinkFirst) return null; // theirs to find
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

  /** The prepared options for a question from the student; null if there's nothing to choose. */
  currentOptions(): Promise<string | null> {
    return this.exclusive(() => this.options());
  }

  /** The student pressed Hint: each press in a position (and each bad try) earns a more specific one. */
  hint(): Promise<string> {
    return this.exclusive(async () => {
      const g = this.game;
      if (!g.isPlayersTurn) throw new Error("Hints are for your own turn.");
      const asked = (g.hintsAsked.get(g.fen) ?? 0) + 1;
      g.hintsAsked.set(g.fen, asked);
      const options = await this.options();
      return [
        "The student pressed the Hint button.",
        hintStep(asked + g.badTries(g.fen)),
        ...[this.triesSoFar()].filter((t) => t !== null),
        ...(options ? [options] : []),
        "",
        g.describe(),
      ].join("\n");
    });
  }

  /**
   * A clue about the best move, for someone exploring: first what to look for, then which piece.
   * The move itself comes from `explore`, so finding it from a clue is still their own work.
   */
  async clue(startFen: string, step: 1 | 2): Promise<{ text: string; square: Square | null }> {
    if (!this.engine) throw new Error("Exploring needs Stockfish.");
    const c = new Chess(startFen);
    const fen = c.fen();
    if (c.isGameOver()) throw new Error("The game is over in this position.");
    const best = (await this.bestLine(fen)).lines[0];
    this.clueMoves.set(fen, best.san);
    if (this.game.decisionFen === fen) this.game.noteClue(fen, step);
    const e = moveEffect(fen, best.san);
    if (step === 2) return { text: `Look at your ${PIECE_NAME[e.piece]} on ${e.from}`, square: e.from };
    return { text: clueText(e, best.score.mate, loosePieces(fen)), square: null };
  }

  private async bestLine(fen: string): Promise<Analysis> {
    const cached = this.analysisCache;
    return cached?.fen === fen ? cached : await this.engine!.analyse(fen, { depth: EVAL_DEPTH });
  }

  /**
   * Exploring, away from the real game: the student tries a move (or asks for the best one) in any
   * position, and the opponent gives its best answer rather than one at the playing level.
   */
  async explore(startFen: string, move?: { from: string; to: string; promotion?: string }): Promise<Explored> {
    if (!this.engine) throw new Error("Exploring needs Stockfish.");
    const c = new Chess(startFen);
    const fen = c.fen();
    if (c.isGameOver()) throw new Error("The game is over in this position.");
    const before = await this.bestLine(fen);
    let m: Move;
    try {
      m = c.move(
        move ? { ...move, promotion: move.promotion ?? "q" } : (this.clueMoves.get(fen) ?? before.lines[0].san),
      );
    } catch {
      throw new Error("That move isn't legal.");
    }
    const after = c.isGameOver()
      ? { fen: c.fen(), result: c.isCheckmate() ? ("checkmate" as const) : ("draw" as const) }
      : await this.engine.analyse(c.fen(), { depth: EVAL_DEPTH });
    const r = reviewMove(m.san, m.lan, before, after, false);
    const verdict = BAD.includes(r.classification)
      ? describeLoss(r)
      : r.classification === "best"
        ? "As good as it gets here"
        : "A sound choice";
    // Checked now, not before the analysis: they may have moved on. Looking back at old positions doesn't count.
    if (this.game.decisionFen === fen)
      this.game.noteTry(fen, { san: m.san, quality: r.classification, verdict }, move === undefined);
    const line = buildLine(fen, trimToQuiet([m.san, ...r.replyLine]), m.san, m.color);
    return {
      plies: buildLine(fen, [m.san, ...r.replyLine.slice(0, 1)], m.san, m.color).plies,
      quality: r.classification,
      eval: r.evalAfter,
      verdict: `${verdict[0].toUpperCase()}${verdict.slice(1)}`,
      line,
    };
  }

  /**
   * On the student's turn: the best moves and how each plays out, plus captures and checks that
   * look tempting but fail. Sent with the event, so the coach doesn't have to ask for each one.
   * In the opening book the book moves are listed elsewhere, so only the bad moves are given.
   */
  private async options(): Promise<string | null> {
    const g = this.game;
    if (!this.engine || !g.isPlayersTurn) return null;
    const fen = g.fen;
    const bookMoves = g.book.continuations(fen).map((c) => c.san);
    if (bookMoves.length) {
      const bad = (await this.sweep(fen, new Set(bookMoves))).lines.filter((l) => l.startsWith("- Clearly worse"));
      return bad.length ? ["Moves outside the book, from a quick check:", ...bad].join("\n") : null;
    }
    const a = await this.analyse(fen, OPTIONS);
    if (!a?.lines[0]) return null;
    const describe = (pv: string[], evalText: string) => {
      const c = new Chess(fen);
      const m = c.move(pv[0]);
      const reply = lineTactics(c.fen(), pv.slice(1, LINE_PLIES), m);
      const loose = loosePieces(c.fen()).filter((p) => p.color === g.playerColor);
      return [
        `${pv[0]} (${evalText}), line: ${pv.slice(0, LINE_PLIES).join(" ")}`,
        `   ${describeEffect(moveEffect(fen, pv[0], g.moveBack()))}.${reply ? ` Answer ${reply.text}.` : ""}${loose.length ? ` Left loose: ${describeLoose(loose).replaceAll("\n", "; ")}.` : ""}`,
      ].join("\n");
    };
    const out = a.lines.map((l, i) => `${i + 1}. ${describe(l.pv, formatWhiteScore(l.score, fen))}`);

    // The moves a learner is drawn to: what's wrong with them is worth knowing in advance.
    const listed = new Set(a.lines.map((l) => l.san));
    const worth = (m: Move) => (m.captured ? PIECE_VALUE[m.captured] : 0) + (/[+#]/.test(m.san) ? 2 : 0);
    const tempting = new Chess(fen)
      .moves({ verbose: true })
      .filter((m) => worth(m) > 0 && !listed.has(m.san))
      .sort((x, y) => worth(y) - worth(x))
      .slice(0, TEMPTING.max);
    const traps: string[] = [];
    const failing: Candidate[] = [];
    for (const m of tempting) {
      if (new Chess(m.after).isGameOver()) continue;
      const reply = (await this.engine.analyse(m.after, { depth: TEMPTING.depth })).lines[0];
      if (!reply || a.lines[0].score.cp + reply.score.cp < TEMPTING.minLoss) continue;
      failing.push({ san: m.san, cp: -reply.score.cp, answer: reply.pv[0] });
      traps.push(`- ${describe([m.san, ...reply.pv], formatWhiteScore(reply.score, m.after))}`);
    }
    const covered = new Set([...listed, ...traps.map((t) => t.slice(2, t.indexOf(" (")))]);
    const { lines: rest, moves: others } = await this.sweep(fen, covered);
    const wrong = wrongAnswers(fen, a.lines[0], [
      ...a.lines.slice(1).map((l) => ({ san: l.san, cp: l.score.cp, answer: l.pv[1] })),
      ...failing,
      ...others,
    ]);
    return [
      "Options for the student now, already checked with Stockfish (for you: don't read them out or give the best move away; no need to check these again):",
      ...out,
      ...(traps.length ? ["Tempting captures and checks that are clearly worse:", ...traps] : []),
      ...rest,
      ...(wrong.length
        ? [`Wrong answers to rule out (moves a question here could lead to): ${wrong.join("; ")}.`]
        : []),
    ].join("\n");
  }

  /** A quick verdict on each legal move not already covered, with the answer that punishes the bad ones. */
  private async sweep(fen: string, covered: Set<string>): Promise<{ lines: string[]; moves: Candidate[] }> {
    const count = new Chess(fen).moves().length;
    if (!this.engine || count <= covered.size) return { lines: [], moves: [] };
    const a = await this.engine.analyse(fen, { depth: SWEEP.depth, multiPv: count });
    const top = a.lines[0].score.cp;
    const fine: string[] = [];
    const worse: string[] = [];
    const bad: string[] = [];
    const moves: Candidate[] = [];
    for (const l of a.lines) {
      if (covered.has(l.san)) continue;
      moves.push({ san: l.san, cp: l.score.cp, answer: l.pv[1] });
      const loss = top - l.score.cp;
      if (loss < SWEEP.fine) fine.push(l.san);
      else if (loss < SWEEP.worse) worse.push(l.san);
      else bad.push(`${l.san} (${formatWhiteScore(l.score, fen)}${l.pv[1] ? `, answer ${l.pv[1]}` : ""})`);
    }
    const lines = [
      "Every other legal move, from a quicker check:",
      ...(fine.length ? [`- Fine: ${fine.join(", ")}`] : []),
      ...(worse.length ? [`- A little worse: ${worse.join(", ")}`] : []),
      ...(bad.length ? [`- Clearly worse: ${bad.join(", ")}`] : []),
    ];
    return { lines, moves };
  }

  /** Ask the coach for a long-term plan if the student needs one, on a calm turn if there is one soon. */
  private planRequest(critical: string | null, threat: Threat | null): string | null {
    if (critical !== null || !this.game.isPlayersTurn) return null;
    const due = this.game.planRequest(threat === null || threat.gainCp < SERIOUS);
    return due && `Plan needed: ${due}.`;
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
        .join(
          ", ",
        )}.${g.retried.length ? ` They also made ${g.retried.length} mistake${g.retried.length === 1 ? "" : "s"} that they took back: count ${g.retried.length === 1 ? "it" : "those"} when judging how hard the game was.` : ""}`,
    ];
    const label = (ply: number, san: string) => g.moveLabel(ply, san);
    const describe = (ply: number, r: (typeof reviewed)[number]["r"]) =>
      `${label(ply, r.san)} (${r.classification}, ${r.evalBefore} -> ${r.evalAfter}): ${describeLoss(r)}. Best was ${r.bestSan}. Lines to show, from ply ${ply}: played ${[r.san, ...r.replyLine].join(" ")}; better ${r.bestLine.join(" ")}.${r.refutation ? ` It allowed ${r.refutation}.` : ""}${r.missed.length ? ` The best move had: ${r.missed.join(", ")}.` : ""}`;
    const bad = reviewed.filter(({ r }) => BAD.includes(r.classification));
    const turning = [...bad]
      .sort((a, b) => b.r.winPctLoss - a.r.winPctLoss || b.r.cpLoss - a.r.cpLoss)
      .slice(0, 5)
      .sort((a, b) => a.ply - b.ply);
    lines.push(
      "",
      turning.length
        ? "Turning points (the student's costliest moves, in order):"
        : `No inaccuracies or worse in the moves that stand${g.retried.length ? ", but see the ones taken back" : ""}.`,
    );
    for (const { ply, r } of turning) lines.push(`- ${describe(ply, r)}`);
    if (g.retried.length) {
      const worst = [...g.retried]
        .sort((a, b) => b.review.cpLoss - a.review.cpLoss)
        .slice(0, 8)
        .sort((a, b) => a.ply - b.ply);
      lines.push(
        "",
        `Taken back and retried (the student made these, then tried again${worst.length < g.retried.length ? `; the ${worst.length} costliest of ${g.retried.length}` : ""}):`,
      );
      for (const { ply, review } of worst) lines.push(`- ${describe(ply, review)}`);
    }
    const unsure = [...g.unsure.values()].filter((u) => u.played).sort((a, b) => a.played!.ply - b.played!.ply);
    if (unsure.length) {
      lines.push("", "Where the student wasn't sure and used What if? before choosing:");
      for (const u of unsure) {
        const p = u.played!;
        lines.push(
          `- ${label(p.ply, p.san)}: ${describeTries(u)}, then played ${p.san} (${p.quality}${p.san === p.best ? "" : `; best was ${p.best}`}).`,
        );
      }
    }
    const first = this.profile.firstIdeas(g.gameId);
    if (first) lines.push("", first);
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

  /** Nothing of the student's is in danger, so they can be left to think for themselves. */
  private calm(critical: string | null, loose: LoosePiece[], threat: Threat | null): boolean {
    const g = this.game;
    return (
      g.isPlayersTurn &&
      critical === null &&
      !new Chess(g.fen).isCheck() &&
      !loose.some((p) => p.color === g.playerColor) &&
      (threat === null || threat.gainCp < SERIOUS)
    );
  }

  /** Worth waking the coach for after the opponent's move, in "mistakes" mode. */
  private important(loose: LoosePiece[], threat: Threat | null, justLeftBook: boolean): boolean {
    const g = this.game;
    return (
      g.isGameOver ||
      loose.some((p) => p.color === g.playerColor) ||
      (loose.some((p) => p.color !== g.playerColor) && g.isPlayersTurn) || // a free piece to spot
      (threat !== null && threat.gainCp >= SERIOUS) ||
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
        "The engine has NOT replied yet: it is waiting so you can explain this move first. The board is offering the student Take back or Continue. Hint at what the move allows; don't reveal the engine's reply.",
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
      notify:
        waiting !== null || mode === "turn" || (mode === "best" && g.isGameOver) || (mode === "mistakes" && important),
    };
  }
}

const PIECE_NAME: Record<string, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

interface Candidate {
  san: string;
  /** For the side to move. */
  cp: number;
  answer?: string;
}

/** What a move newly does from its square: own pieces it guards, enemy pieces it attacks. */
function newContacts(m: Move): { guards: Set<Square>; attacks: Set<Square> } {
  const before = new Chess(m.before);
  const after = new Chess(m.after);
  const guards = new Set<Square>();
  const attacks = new Set<Square>();
  for (const row of after.board())
    for (const p of row) {
      if (!p || p.square === m.to || (p.type === "k" && p.color === m.color)) continue;
      if (!after.attackers(p.square, m.color).includes(m.to)) continue;
      if (before.attackers(p.square, m.color).includes(m.from)) continue;
      (p.color === m.color ? guards : attacks).add(p.square);
    }
  return { guards, attacks };
}

/**
 * The bad moves a student is most likely to answer the coach's question with, because they share
 * something with the best move or look active. In the games reviewed, nearly every mistake was one of these.
 */
function wrongAnswers(fen: string, top: { san: string; score: { cp: number } }, others: Candidate[]): string[] {
  const legal = new Map(new Chess(fen).moves({ verbose: true }).map((m) => [m.san, m]));
  const best = legal.get(top.san);
  if (!best) return [];
  const bestDoes = newContacts(best);
  const attacked = new Set(
    loosePieces(fen)
      .filter((p) => p.color === best.color)
      .map((p) => p.square),
  );
  const { max, maxPerPiece, minChances, minLoss, minLossWhenWinning, winning } = WRONG_ANSWERS;
  return others
    .flatMap((o) => {
      const m = legal.get(o.san);
      const loss = top.score.cp - o.cp;
      const chances = winPct(top.score.cp) - winPct(o.cp);
      if (!m || (chances < minChances && loss < (o.cp >= winning ? minLossWhenWinning : minLoss))) return [];
      const does = newContacts(m);
      const why: [number, string][] = [];
      if (m.from === best.from) why.push([3, "the right piece, wrong square"]);
      else if (m.to === best.to) why.push([3, "the right square, wrong piece"]);
      else if (m.piece === best.piece) why.push([2, `another ${PIECE_NAME[m.piece]} move`]);
      if ([...does.guards].some((s) => bestDoes.guards.has(s))) why.push([2, "guards the same piece"]);
      if (attacked.has(m.from)) why.push([2, "moves a piece that's under attack"]);
      if (m.captured) why.push([2, "a capture"]);
      if (/[+#]/.test(m.san)) why.push([2, "a check"]);
      if (does.attacks.size) why.push([1, "attacks something"]);
      const score = why.reduce((n, [w]) => n + w, 0);
      const text = `${o.san} (${why.map(([, t]) => t).join(", ")}${o.answer ? `; fails to ${o.answer}` : ""})`;
      return score ? [{ score, loss, text, from: m.from }] : [];
    })
    .sort((x, y) => y.score - x.score || x.loss - y.loss)
    .filter((w, i, all) => all.slice(0, i).filter((x) => x.from === w.from).length < maxPerPiece)
    .slice(0, max)
    .map((w) => w.text);
}

/** What to look for, without naming the piece or the move. */
function clueText(e: MoveEffect, mate: number | null, loose: LoosePiece[]): string {
  if (mate !== null && mate > 0) return `There's a forced checkmate here${e.check ? ". Start with your checks" : ""}`;
  if (e.check && e.captured) return "Look at your checks and captures: one move is both";
  if (e.check) return "Look at your checks: one of them is strong here";
  if (e.captured) return "Look at what you can capture, and what happens after each one";
  if (loose.some((p) => p.color === e.color && p.square === e.from))
    return "Something of yours is in danger. Find it a better square";
  if (/^O-O/.test(e.san)) return "Think about your king's safety";
  if (e.promotion) return "Look at how far your pawns have come";
  if (e.fork) return "One move makes two threats at once";
  if (e.attacks.length || e.discovered.length) return "You can attack something of your opponent's";
  if (loose.some((p) => p.color === e.color)) return "Something of yours is in danger. Find a move that deals with it";
  return "It's a quiet move, not a check or a capture. What could be doing a better job?";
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
