// Game state shared by the MCP tools and the board UI.
// The server is the single source of truth: the UI and Claude both read from here.
// This class is synchronous state only; engine work lives in tutor.ts.
import { Chess, type Color, type Move, type Square } from "chess.js";
import type { MoveClass, MoveReview } from "./analysis.js";
import type { ShownLine } from "./lines.js";
import { describeOpening, type OpeningBook, type OpeningStatus } from "./openings.js";
import { describeContacts, describeStrategy, planKey } from "./strategy.js";
import { speechParts } from "./tts.js";

export interface Arrow {
  from: Square;
  to: Square;
  color?: string;
}
export interface Highlight {
  square: Square;
  color?: string;
}
export interface CoachMessage {
  id: number;
  text: string;
  at: number;
  /** Number of spoken parts (sentences), for reading aloud part by part */
  parts: number;
  /** Lines the student can play through on the board. */
  lines: ShownLine[];
  /** Half-moves played when the message was written: once the game moves on, it's no longer read out. */
  ply: number;
}

/** Something the student asked. Kept apart from the coach's messages, which are read aloud and waited for. */
export interface Question {
  id: number;
  text: string;
  /** The coach message it came after (0 if none), to show the conversation in order. */
  afterCoachId: number;
}

/**
 * When the board pushes moves to Claude, and whether the opponent waits for the coach:
 *  step      the coach comments on the student's move, then (after Continue) on the opponent's reply
 *  turn      one comment per turn, after the opponent replies; the opponent waits after a mistake
 *  best      no commentary: the board itself names the best move after each of the student's; the
 *            opponent waits after a mistake, and the coach explains it
 *  mistakes  only mistakes and important moments; the opponent waits after a mistake
 *  ask       only when the student asks; the opponent never waits
 */
export type CoachMode = "step" | "turn" | "best" | "mistakes" | "ask";

/** The opponent is holding its reply so the coach can comment first. */
export interface Waiting {
  /** "step": step-by-step mode (the board continues by itself after the comment); "mistake": the student decides */
  reason: "step" | "mistake";
  /** Id of the latest coach message when the wait began (0 if none): a message with a higher id is the comment.
   * (Ids, not counts: only the last 50 messages are kept, so the count stops growing in a long game.) */
  afterCoachId: number;
  /** After a mistake: how the opponent can answer it, for the student to look at if they want. */
  allows?: ShownLine;
  /** After a mistake: the better move and how it goes, hidden until the student asks. */
  better?: ShownLine;
}

export interface Settings {
  coachMode: CoachMode;
  /** On calm turns the coach talks about the move just played and doesn't hint at the next one. */
  thinkFirst: boolean;
  level: number;
  showBook: boolean;
  showEval: boolean;
  /** Read coach messages aloud */
  speak: boolean;
  /** Kokoro voice id */
  voice: string;
  /** Speaking speed (1 = natural) */
  speed: number;
}

export interface OpeningSnapshot {
  eco: string;
  name: string;
  inBook: boolean;
  leftBook: string | null;
  /** Moves of the named line, e.g. ["e4", "e5", "Nf3", "Nc6", "Bc4"] */
  namedLine: string[];
  /** The book's main line from the current position onward (SAN). */
  mainLine: string[];
  /** Book moves available now. */
  continuations: { san: string; name?: string; from: Square; to: Square }[];
}

/** What the student is aiming for in the long run, as the coach put it. */
export interface Plan {
  text: string;
  /** Half-moves played when it was made. */
  ply: number;
  /** The student came up with it, rather than the coach. */
  own: boolean;
  /** What the position was like then (planKey): when that changes, the plan needs another look. */
  key: string;
}

/** Half-moves a plan is left alone for, and after which it's looked at again in any case. */
const PLAN_SETTLES = 8;
const PLAN_AGES = 24;
/** How long a new plan can wait for a calm turn: some games never have one. */
const PLAN_WAITS = 4;
/** A take back this short doesn't throw the plan away. */
const PLAN_SURVIVES = 6;

/** A position where the student tried moves in What if? before choosing: they weren't sure what to play. */
export interface Unsure {
  tried: { san: string; quality: MoveClass; verdict: string }[];
  /** They pressed "Reveal best", so finding that move wasn't their own work. */
  revealed: string | null;
  /** Clues they asked for before that: 0, 1 (what to look for) or 2 (which piece). */
  clues: number;
  /** What they went on to play, once they have. */
  played: { ply: number; san: string; quality: MoveClass; best: string } | null;
  /** The coach has heard about it. */
  told: boolean;
}

/** One half-move of the game, for browsing back through it. */
export interface PlyInfo {
  san: string;
  from: Square;
  to: Square;
  /** Position after the move */
  fen: string;
  /** Evaluation of that position (White's view), if it was analysed */
  eval: string | null;
  /** Quality of the move, for the student's moves */
  quality: MoveClass | null;
  /** Centipawns lost compared with the engine's best move, for the student's moves */
  lossCp: number | null;
}

export interface GameSnapshot {
  version: number;
  fen: string;
  pgn: string;
  turn: Color;
  playerColor: Color;
  status: string;
  gameOver: boolean;
  /** "1-0", "0-1" or "½-½" once the game is over. */
  result: string | null;
  history: string[];
  lastMove: { from: Square; to: Square } | null;
  /** from-square -> legal to-squares, only populated when it's the player's turn */
  legalMoves: Record<string, string[]>;
  arrows: Arrow[];
  highlights: Highlight[];
  coach: CoachMessage[];
  questions: Question[];
  settings: Settings;
  opening: OpeningSnapshot | null;
  /** Evaluation from White's point of view, e.g. "+0.3", "M2" */
  eval: string | null;
  /** Review of the student's last move */
  review: MoveReview | null;
  engine: string;
  startFen: string;
  startEval: string | null;
  plies: PlyInfo[];
  speech: { status: string; error: string | null };
  /** Set while the opponent waits for the coach (the student can take back or continue). */
  waiting: Waiting | null;
  /** The long-term plan, once there is one. */
  plan: string | null;
  /** The plan is the student's own idea, not the coach's suggestion. */
  planIsOwn: boolean;
}

export const formatMoves = (sans: string[], firstMoveNumber = 1, blackFirst = false) => {
  const out: string[] = [];
  let n = firstMoveNumber,
    i = 0;
  if (blackFirst && sans.length) {
    out.push(`${n}...${sans[0]}`);
    i = 1;
    n++;
  }
  for (; i < sans.length; i += 2) out.push(`${n++}.${sans[i]}${sans[i + 1] ? ` ${sans[i + 1]}` : ""}`);
  return out.join(" ");
};

export class Game {
  private chess = new Chess();
  private startFen = new Chess().fen();
  playerColor: Color = "w";
  version = 0;
  arrows: Arrow[] = [];
  highlights: Highlight[] = [];
  coach: CoachMessage[] = [];
  questions: Question[] = [];
  private nextQuestionId = 1;
  settings: Settings = {
    coachMode: "turn",
    thinkFirst: false,
    level: 2,
    showBook: true,
    showEval: false,
    speak: true,
    voice: "af_heart",
    speed: 1.2,
  };
  speech: GameSnapshot["speech"] = { status: "off", error: null };
  waiting: Waiting | null = null;
  /** Ended by agreement or by resigning, rather than on the board. */
  ended: "agreed" | "resigned" | null = null;
  plan: Plan | null = null;
  /** Half-moves played when a new plan was first wanted. */
  private planWanted: number | null = null;
  private nextCoachId = 1;
  evalText: string | null = null;
  review: MoveReview | null = null;
  engineName = "built-in";
  /** Quality of each half-move by ply index (student moves only). */
  quality: (MoveClass | null)[] = [];
  /** Centipawns lost by each half-move, by ply index (student moves only). */
  lossCp: (number | null)[] = [];
  /** The full review of each student move, by ply index. */
  reviews: (MoveReview | null)[] = [];
  /** Bad moves the student took back, so the game review can still talk about them. */
  retried: { ply: number; fen: string; review: MoveReview }[] = [];
  /** Hints asked for, by position. */
  hintsAsked = new Map<string, number>();
  /** Where the student used What if? to decide, by position. */
  unsure = new Map<string, Unsure>();
  /** Identifies this game in the student's profile. */
  gameId = "";
  /** Evaluations seen so far, by FEN (White's view). */
  evalByFen = new Map<string, string>();
  private lastMove: { from: Square; to: Square } | null = null;

  /** Called on every state change (used to push updates to the board). */
  onChange: () => void = () => {};

  constructor(readonly book: OpeningBook) {}

  bump() {
    this.version++;
    this.onChange();
  }

  get fen() {
    return this.chess.fen();
  }
  get turn() {
    return this.chess.turn();
  }
  get isGameOver() {
    return this.ended !== null || this.chess.isGameOver();
  }
  /** The final score, "1-0", "0-1" or "½-½"; null while the game is on. */
  get result(): "1-0" | "0-1" | "½-½" | null {
    if (!this.isGameOver) return null;
    const loser = this.ended === "resigned" ? this.playerColor : this.chess.isCheckmate() ? this.chess.turn() : null;
    return loser === null ? "½-½" : loser === "w" ? "0-1" : "1-0";
  }
  get isPlayersTurn() {
    return !this.isGameOver && this.chess.turn() === this.playerColor;
  }
  legalSans() {
    return this.chess.moves();
  }

  newGame(color: Color = "w", fen?: string) {
    this.chess = fen ? new Chess(fen) : new Chess();
    this.startFen = this.chess.fen();
    this.playerColor = color;
    this.waiting = null;
    this.ended = null;
    this.plan = null;
    this.planWanted = null;
    this.arrows = [];
    this.highlights = [];
    this.coach = [];
    this.questions = [];
    this.lastMove = null;
    this.review = null;
    this.evalText = null;
    this.quality = [];
    this.lossCp = [];
    this.reviews = [];
    this.retried = [];
    this.hintsAsked.clear();
    this.unsure.clear();
    this.gameId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.evalByFen.clear();
    this.bump();
  }

  get plyCount() {
    return this.chess.history().length;
  }

  /** The position after `ply` half-moves (0 = the start). */
  fenAt(ply: number): string {
    if (ply === 0) return this.startFen;
    const m = this.chess.history({ verbose: true })[ply - 1];
    if (!m) throw new Error(`the game only has ${this.plyCount} half-moves`);
    return m.after;
  }

  /** Bad moves already tried, and taken back, in a position. */
  badTries(fen: string): number {
    return this.retried.filter((r) => r.fen === fen).length;
  }

  /** The position the student is choosing a move in: after a mistake, the one they could take back to. */
  get decisionFen(): string | null {
    if (this.waiting?.reason === "mistake") return this.fenAt(this.plyCount - 1);
    return this.isPlayersTurn ? this.fen : null;
  }

  /** The student tried a move in What if? (or had the best one revealed) while choosing their move. */
  noteTry(fen: string, t: Unsure["tried"][number], revealed: boolean) {
    const u = this.unsureAt(fen);
    if (revealed) u.revealed = t.san;
    else if (!u.tried.some((x) => x.san === t.san)) u.tried.push(t);
  }

  /** The student asked for a clue in What if? while choosing their move. */
  noteClue(fen: string, step: number) {
    const u = this.unsureAt(fen);
    u.clues = Math.max(u.clues, step);
  }

  private unsureAt(fen: string): Unsure {
    const u = this.unsure.get(fen) ?? { tried: [], revealed: null, clues: 0, played: null, told: false };
    u.told = false;
    this.unsure.set(fen, u);
    return u;
  }

  /** The student and the opponent stop here: a draw both agreed to, or the student resigning. */
  end(how: "agreed" | "resigned") {
    if (this.isGameOver) throw new Error("The game is already over.");
    this.ended = how;
    this.waiting = null;
    this.arrows = [];
    this.highlights = [];
    this.bump();
  }

  /** Side to move after `ply` half-moves. */
  turnAt(ply: number): Color {
    const start = this.startFen.split(" ")[1] as Color;
    return ply % 2 === 0 ? start : start === "w" ? "b" : "w";
  }

  /** Apply a move for the side to move. Throws on illegal moves. */
  applyMove(move: string | { from: string; to: string; promotion?: string }): Move {
    let m: Move;
    try {
      m = this.chess.move(move);
    } catch {
      throw new Error(`Illegal move: ${typeof move === "string" ? move : `${move.from}-${move.to}`}`);
    }
    this.lastMove = { from: m.from, to: m.to };
    // Annotations belong to the position they were drawn on.
    this.arrows = [];
    this.highlights = [];
    this.bump();
    return m;
  }

  /** Rewind the game so that only the first `ply` half-moves remain. Returns the moves undone. */
  rewindTo(ply: number): string[] {
    const target = Math.max(0, Math.min(ply, this.plyCount));
    const undone: string[] = [];
    for (let i = target; i < this.reviews.length; i++) {
      const r = this.reviews[i];
      if (r && ["inaccuracy", "mistake", "blunder"].includes(r.classification))
        this.retried.push({ ply: i, fen: this.fenAt(i), review: r });
    }
    for (let n = this.plyCount; n > target; n--) {
      const m = this.chess.undo();
      if (!m) break;
      undone.unshift(m.san);
    }
    this.reviews.length = Math.min(this.reviews.length, target);
    this.quality.length = Math.min(this.quality.length, target);
    this.lossCp.length = Math.min(this.lossCp.length, target);
    this.waiting = null;
    this.ended = null;
    if (this.plan && target < this.plan.ply - PLAN_SURVIVES) this.plan = null;
    else if (this.plan) this.plan.ply = Math.min(this.plan.ply, target);
    if (this.planWanted !== null) this.planWanted = Math.min(this.planWanted, target);
    const last = this.chess.history({ verbose: true }).at(-1);
    this.lastMove = last ? { from: last.from, to: last.to } : null;
    this.arrows = [];
    this.highlights = [];
    this.review = null;
    this.bump();
    return undone;
  }

  /** The move `back` half-moves before the last one (0 = the last move). */
  moveBack(back = 0): Move | undefined {
    return this.chess.history({ verbose: true }).at(-1 - back);
  }

  /** The move at ply index `i` with its number, e.g. "12.Nf3" or "12...Nc6". */
  moveLabel(i: number, san: string): string {
    const parts = this.startFen.split(" ");
    const n = Number(parts[5] ?? 1) + Math.floor((i + (parts[1] === "b" ? 1 : 0)) / 2);
    return `${n}${this.turnAt(i) === "w" ? "." : "..."}${san}`;
  }

  /** The ply to rewind to for "take back": the student's previous turn. */
  takebackPly(): number {
    let ply = this.plyCount - 1;
    while (ply > 0 && this.turnAt(ply) !== this.playerColor) ply--;
    return Math.max(ply, 0);
  }

  openingStatus(): OpeningStatus {
    return this.book.status(this.startFen, this.chess.history({ verbose: true }));
  }

  /** Id of the most recent coach message, or 0. Ids keep increasing across games. */
  get lastCoachId() {
    return this.nextCoachId - 1;
  }

  /** Show the student's question in the conversation. */
  ask(text: string) {
    this.questions.push({ id: this.nextQuestionId++, text, afterCoachId: this.lastCoachId });
    if (this.questions.length > 50) this.questions.shift();
    this.bump();
  }

  say(text: string, arrows?: Arrow[], highlights?: Highlight[], lines: ShownLine[] = []) {
    this.coach.push({
      id: this.nextCoachId++,
      text,
      at: Date.now(),
      parts: speechParts(text).length,
      ply: this.plyCount,
      lines,
    });
    if (this.coach.length > 50) this.coach.shift();
    if (arrows) this.arrows = arrows;
    if (highlights) this.highlights = highlights;
    this.bump();
  }

  /** A plan passed again unchanged still belongs to whoever thought of it. */
  setPlan(text: string, own = this.plan?.text === text && this.plan.own) {
    this.plan = { text, own, ply: this.plyCount, key: planKey(this.fen, this.playerColor) };
    this.planWanted = null;
    this.bump();
  }

  /** planDue, held back for a calm turn, but not for long. */
  planRequest(calm: boolean): string | null {
    const due = this.planDue();
    if (!due) {
      this.planWanted = null;
      return null;
    }
    this.planWanted ??= this.plyCount;
    return calm || this.plyCount - this.planWanted >= PLAN_WAITS ? due : null;
  }

  /** Why the student needs a plan now, or a new one; null while the current one holds. */
  planDue(): string | null {
    if (this.isGameOver) return null;
    if (!this.plan) {
      const moveNo = Number(this.fen.split(" ")[5]);
      const inBook = this.book.continuations(this.fen).length > 0;
      return moveNo >= (inBook ? 9 : 6) ? "the student has no long-term plan yet" : null;
    }
    const age = this.plyCount - this.plan.ply;
    if (age >= PLAN_AGES) return "the plan is a dozen moves old";
    if (age >= PLAN_SETTLES && planKey(this.fen, this.playerColor) !== this.plan.key)
      return "the position has changed since the plan was made";
    return null;
  }

  /**
   * The position has been on the board before: how often, and which of the student's moves would make it a
   * draw at once. Null the first time.
   */
  private repetition(): string | null {
    if (this.isGameOver) return null;
    const key = (fen: string) => fen.split(" ").slice(0, 4).join(" ");
    const seen = new Map<string, number>();
    for (const fen of [this.startFen, ...this.chess.history({ verbose: true }).map((m) => m.after)])
      seen.set(key(fen), (seen.get(key(fen)) ?? 0) + 1);
    const times = seen.get(key(this.fen)) ?? 1;
    const drawing = this.chess.moves({ verbose: true }).filter((m) => (seen.get(key(m.after)) ?? 0) >= 2);
    const facts = [
      ...(times > 1 ? ["this exact position has now been on the board twice; a third time is a draw"] : []),
      ...(drawing.length ? [`a draw at once by repetition: ${drawing.map((m) => m.san).join(", ")}`] : []),
    ];
    return facts.length
      ? `Repetition (counted by the server): ${facts.join(". ")}. A draw is good for the side that stands worse.`
      : null;
  }

  updateSettings(s: Partial<Settings>) {
    this.settings = { ...this.settings, ...s };
    this.bump();
  }

  status(): string {
    const c = this.chess;
    const side = c.turn() === "w" ? "White" : "Black";
    if (this.ended === "agreed") return "Draw agreed.";
    if (this.ended === "resigned") return `You resigned. ${this.playerColor === "w" ? "Black" : "White"} wins.`;
    if (c.isCheckmate()) return `Checkmate. ${side === "White" ? "Black" : "White"} wins.`;
    if (c.isStalemate()) return "Draw by stalemate.";
    if (c.isInsufficientMaterial()) return "Draw: insufficient material.";
    if (c.isThreefoldRepetition()) return "Draw by threefold repetition.";
    if (c.isDraw()) return "Draw.";
    const you = c.turn() === this.playerColor ? " (your move)" : "";
    return `${side} to move${c.inCheck() ? ", in check" : ""}${you}.`;
  }

  private openingSnapshot(): OpeningSnapshot | null {
    const o = this.openingStatus();
    if (!o.opening && !o.leftBook) return null;
    const lb = o.leftBook;
    const probe = new Chess(this.chess.fen());
    const continuations = o.continuations.slice(0, 6).map((c) => {
      const m = probe.move(c.san);
      probe.undo();
      return { san: c.san, ...(c.name ? { name: c.name } : {}), from: m.from, to: m.to };
    });
    return {
      eco: o.opening?.eco ?? "",
      name: o.opening?.name ?? "Unnamed line",
      inBook: o.inBook,
      leftBook: lb ? `${lb.moveNumber}${lb.color === "w" ? "." : "..."}${lb.san}` : null,
      namedLine: o.opening
        ? o.opening.pgn
            .replace(/\d+\.(\.\.)?/g, " ")
            .trim()
            .split(/\s+/)
        : [],
      mainLine: o.inBook ? this.book.mainLine(this.chess.fen(), 10) : [],
      continuations,
    };
  }

  snapshot(): GameSnapshot {
    const c = this.chess;
    const legalMoves: Record<string, string[]> = {};
    if (this.isPlayersTurn) {
      for (const m of c.moves({ verbose: true })) {
        legalMoves[m.from] ??= [];
        const list = legalMoves[m.from];
        if (!list.includes(m.to)) list.push(m.to);
      }
    }
    return {
      version: this.version,
      fen: c.fen(),
      pgn: c.pgn(),
      turn: c.turn(),
      playerColor: this.playerColor,
      status: this.status(),
      gameOver: this.isGameOver,
      result: this.result,
      history: c.history(),
      lastMove: this.lastMove,
      legalMoves,
      arrows: this.arrows,
      highlights: this.highlights,
      coach: this.coach,
      questions: this.questions,
      settings: this.settings,
      opening: this.openingSnapshot(),
      eval: this.evalText,
      review: this.review,
      engine: this.engineName,
      startFen: this.startFen,
      startEval: this.evalByFen.get(this.startFen) ?? null,
      speech: this.speech,
      waiting: this.waiting,
      plan: this.plan?.text ?? null,
      planIsOwn: this.plan?.own ?? false,
      plies: c.history({ verbose: true }).map((m, i) => ({
        san: m.san,
        from: m.from,
        to: m.to,
        fen: m.after,
        eval: this.evalByFen.get(m.after) ?? null,
        quality: this.quality[i] ?? null,
        lossCp: this.lossCp[i] ?? null,
      })),
    };
  }

  /** A text description of the position for Claude. */
  describe(): string {
    const c = this.chess;
    return [
      `Student plays: ${this.playerColor === "w" ? "White" : "Black"}`,
      `Status: ${this.ended === "resigned" ? "The student resigned." : this.status()}`,
      `FEN: ${c.fen()}`,
      `Moves: ${formatMoves(c.history()) || "(none yet)"}`,
      describeOpening(this.openingStatus()),
      ...(this.evalText ? [`Engine evaluation (White's view): ${this.evalText}`] : []),
      ...[this.repetition()].filter((r) => r !== null),
      `Material: ${describeMaterial(c.fen())}`,
      "Board (White at bottom, uppercase = White):",
      c.ascii(),
      `Legal moves for side to move: ${(!this.ended && c.moves().join(", ")) || "(none)"}`,
      ...(this.isGameOver ? [] : [describeContacts(c.fen()), describeStrategy(c.fen(), this.playerColor)]),
      ...(this.plan
        ? [
            `${this.plan.own ? "The student's own plan" : 'The plan you suggested (say "the plan I suggested", never "your plan")'}, shown beside the board: ${this.plan.text}`,
          ]
        : []),
    ].join("\n");
  }
}

const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const PIECE_NAMES: [string, string, string][] = [
  ["q", "queen", "queens"],
  ["r", "rook", "rooks"],
  ["b", "bishop", "bishops"],
  ["n", "knight", "knights"],
  ["p", "pawn", "pawns"],
];

/** Who is ahead on material and with what, e.g. "White is up 1 (White has a pawn more)". */
export function describeMaterial(fen: string): string {
  const count: Record<string, number> = {};
  for (const ch of fen.split(" ")[0]) if (/[a-z]/i.test(ch)) count[ch] = (count[ch] ?? 0) + 1;
  const diff: string[] = [];
  let balance = 0;
  for (const [p, one, many] of PIECE_NAMES) {
    const d = (count[p.toUpperCase()] ?? 0) - (count[p] ?? 0);
    balance += d * PIECE_VALUE[p];
    if (d) diff.push(`${d > 0 ? "White" : "Black"} has ${Math.abs(d)} ${Math.abs(d) === 1 ? one : many} more`);
  }
  if (!diff.length) return "level (same pieces)";
  const lead = balance === 0 ? "level in points" : `${balance > 0 ? "White" : "Black"} is up ${Math.abs(balance)}`;
  return `${lead} (${diff.join(", ")})`;
}
