// Chess tutor MCP server (spike).
//
// One stdio process that:
//  - exposes chess tools to Claude
//  - provides the board as an MCP App (rendered inline by hosts that support MCP Apps, e.g. Claude Desktop)
//  - serves the same board on http://127.0.0.1 for hosts that don't (e.g. Claude Code)
//  - pushes the student's moves into Claude Code as channel events (claude/channel, research preview)
//
// stdout belongs to the MCP protocol: log only to stderr.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Chess } from "chess.js";
import { z } from "zod";
import { describeAnalysis, describeLoose, describeLoss, describeThreat, loosePieces } from "./analysis.js";
import { COACH_SAY_DESCRIPTION, INSTRUCTIONS, replyGuide } from "./coaching.js";
import { formatWhiteScore, LEVELS, levelInfo } from "./engine.js";
import type { Arrow, Highlight } from "./game.js";
import { CoachInbox } from "./inbox.js";
import { buildLine, MAX_LINE_PLIES, type ShownLine } from "./lines.js";
import { describeOpening, OpeningBook } from "./openings.js";
import { describeContacts, describeStrategy } from "./strategy.js";
import { describePins, findPins } from "./tactics.js";
import { Speech, VOICES } from "./tts.js";
import { Tutor } from "./tutor.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const BOARD_HTML = path.join(ROOT, "dist", "board.html");
const BOARD_URI = "ui://chess-tutor/board.html";
const PREFERRED_PORT = Number(process.env.CHESS_TUTOR_PORT ?? 8787);
const TOKEN = crypto.randomBytes(16).toString("hex");

const log = (...a: unknown[]) => console.error("[chess-tutor]", ...a);
const bookLoad = Date.now();
const book = new OpeningBook();
log(`opening book: ${book.size} named positions in ${Date.now() - bookLoad}ms`);
const tutor = await Tutor.create(book);
const game = tutor.game;
log(`engine: ${game.engineName}`);

// Text-to-speech (Kokoro, in a worker process). The model loads in the background.
const speech = new Speech();
speech.onStatus = () => {
  game.speech = { status: speech.status, error: speech.error };
  game.bump();
  log(`speech: ${speech.status}${speech.error ? ` (${speech.error})` : ""}`);
};
if (game.settings.speak) speech.start(game.settings.voice);

/** Start synthesising a coach message right away, so the audio is ready when the board asks. */
function prefetchSpeech(text: string) {
  if (game.settings.speak) speech.prefetch(text, game.settings.voice, game.settings.speed);
}

async function speechFor(id: number, part: number): Promise<Buffer> {
  const msg = game.coach.find((m) => m.id === id);
  if (!msg) throw new Error("no such message");
  return speech.part(msg.text, part, game.settings.voice, game.settings.speed);
}

// Board clients listening for changes (Server-Sent Events), so they don't have to poll.
const listeners = new Set<http.ServerResponse>();
game.onChange = () => {
  for (const res of listeners) res.write(`data: ${game.version}\n\n`);
};

function applySettings(s: Record<string, unknown>) {
  tutor.updateSettings(Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)));
  if (game.settings.speak) speech.start(game.settings.voice); // also warms up a newly chosen voice
}
let boardUrl = "(board server not started)";

const server = new McpServer(
  { name: "chess-tutor", version: "0.2.0" },
  {
    capabilities: { experimental: { "claude/channel": {} } },
    instructions: INSTRUCTIONS,
  },
);

// ---- Channel push (Claude Code) -------------------------------------------
// Silently dropped by hosts that don't load this server as a channel.
async function pushToClaude(content: string, meta: Record<string, string>) {
  try {
    await server.server.notification({
      method: "notifications/claude/channel",
      params: { content, meta },
    } as never);
  } catch (e) {
    log("channel notification failed:", e);
  }
}

const guide = (meta: Record<string, string>) =>
  replyGuide(meta, { over: game.isGameOver, mode: game.settings.coachMode, thinkFirst: game.settings.thinkFirst });
const inbox = new CoachInbox(pushToClaude, guide);

// When the game moves on, commentary still waiting to be spoken is out of date: drop it,
// so it doesn't hold up speech for the next comment.
async function handlePlayerMove(from: string, to: string, promotion?: string) {
  speech.cancelQueued();
  const last = game.lastCoachId;
  await inbox.run(() => tutor.playerMove(from, to, promotion));
  // In "best move" mode the server has written the comment itself.
  if (game.lastCoachId > last) prefetchSpeech(game.coach.at(-1)?.text ?? "");
}

async function handleNewGame(color: "w" | "b", fen?: string) {
  speech.cancelQueued();
  await inbox.run(() => tutor.newGame(color, fen));
}

async function handleContinue() {
  speech.cancelQueued();
  await inbox.run(() => tutor.continue());
}

async function handleRewind(ply?: number) {
  speech.cancelQueued();
  await inbox.run(() => (ply === undefined ? tutor.takeback() : tutor.rewind(ply)));
}

/** Offer a draw or resign. A declined draw changes nothing, so the coach isn't told. */
async function handleEnd(how: "draw" | "resign") {
  if (how === "draw") {
    const event = await tutor.offerDraw();
    if (!event) return;
    speech.cancelQueued();
    await inbox.run(async () => event);
    return;
  }
  speech.cancelQueued();
  await inbox.run(() => tutor.resign());
}

async function handleHint() {
  const event = await tutor.hint();
  game.ask("Can I have a hint?");
  await inbox.question(event, "hint");
}

/** What the student has on the board while exploring: moves played from a position of the real game. */
const ExploringSchema = z.object({ ply: z.number().int().min(0), moves: z.array(z.string().max(12)).max(200) });

async function handleQuestion(text: string, exploring?: z.infer<typeof ExploringSchema>) {
  const tries = tutor.triesSoFar();
  if (exploring) {
    const c = new Chess(game.fenAt(exploring.ply));
    for (const m of exploring.moves) c.move(m);
    game.ask(text);
    await inbox.question(
      [
        `Student asks: ${text}`,
        "",
        `They are EXPLORING, not playing: from ply ${exploring.ply} of the game they tried ${exploring.moves.join(" ") || "(nothing yet)"}. The question is most likely about that position (pass its FEN to try_move or analyse_position). To attach a line there, use ply ${exploring.ply} and start it with the moves they tried:`,
        `FEN: ${c.fen()}`,
        c.ascii(),
        ...(tries ? [tries] : []),
        ...(c.isGameOver() ? [] : [describeContacts(c.fen()), describeStrategy(c.fen(), game.playerColor)]),
        "",
        "The real game, for reference:",
        game.describe(),
      ].join("\n"),
    );
    return;
  }
  game.ask(text);
  const fen = game.fen;
  const options = await tutor.currentOptions();
  await inbox.question(
    [
      `Student asks: ${text}`,
      ...(tries ? [tries] : []),
      ...(options && game.fen === fen ? ["", options] : []),
      "",
      game.describe(),
    ].join("\n"),
  );
}

const SettingsSchema = z.object({
  coachMode: z
    .enum(["step", "turn", "best", "mistakes", "ask"])
    .optional()
    .describe(
      "When the coach hears about moves: step (a comment on the student's move before the opponent replies, then on the reply), turn (one comment per turn, after the opponent has replied), best (the board itself names the best move after each of the student's moves; the coach only explains mistakes), mistakes (only mistakes and important moments), or ask (only questions). In step/turn/best/mistakes the opponent waits after a mistake so the coach can explain first",
    ),
  thinkFirst: z
    .boolean()
    .optional()
    .describe(
      "Let me think first: when nothing of theirs is in danger, the coach talks about the move just played and doesn't hint at the next one",
    ),
  level: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe("Engine strength 1-10 (1 = new player, 2 = beginner, 10 = full Stockfish)"),
  showBook: z.boolean().optional().describe("Show the opening book line on the board"),
  showEval: z.boolean().optional().describe("Show the evaluation bar on the board"),
  speak: z.boolean().optional().describe("Read coach messages aloud"),
  voice: z
    .enum(VOICES.map((v) => v.id) as [string, ...string[]])
    .optional()
    .describe("Voice for reading aloud"),
  speed: z.number().min(0.6).max(2).optional().describe("Speaking speed (1 = natural, default 1.2)"),
});

const ExploreSchema = z.object({
  fen: z.string().max(100),
  move: z.object({ from: z.string(), to: z.string() }).optional(),
});

const ClueSchema = z.object({ fen: z.string().max(100), step: z.union([z.literal(1), z.literal(2)]) });
const EndSchema = z.object({ how: z.enum(["draw", "resign"]) });

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const stateResult = () => ({
  content: [{ type: "text" as const, text: game.describe() }],
  structuredContent: game.snapshot() as unknown as Record<string, unknown>,
});
const errorResult = (e: unknown) => ({ ...text((e as Error).message), isError: true });

// ---- Tools for Claude ------------------------------------------------------
registerAppTool(
  server,
  "show_board",
  {
    title: "Show chess board",
    description:
      "Show the interactive chess board. In hosts with MCP Apps support it renders inline; it also returns a URL for the browser board.",
    inputSchema: z.object({}),
    _meta: { ui: { resourceUri: BOARD_URI } },
  },
  async () => ({
    content: [{ type: "text", text: `Browser board: ${boardUrl}\n\n${game.describe()}` }],
    structuredContent: game.snapshot() as unknown as Record<string, unknown>,
  }),
);

server.registerTool(
  "open_board_in_browser",
  { description: "Open the chess board in the user's default web browser.", inputSchema: z.object({}) },
  async () => {
    spawn("open", [boardUrl], { stdio: "ignore", detached: true }).unref();
    return text(`Opened ${boardUrl}`);
  },
);

server.registerTool(
  "get_state",
  {
    description:
      "Get the current position: FEN, move list, opening, evaluation, ASCII board, status and legal moves. Always call this rather than tracking the board yourself.",
    inputSchema: z.object({}),
  },
  async () => stateResult(),
);

server.registerTool(
  "analyse_position",
  {
    description:
      "Stockfish analysis of the current position (or a given FEN): the top lines with evaluations from White's point of view. Use this to check any claim before you make it.",
    inputSchema: z.object({
      fen: z.string().optional(),
      lines: z.number().int().min(1).max(5).default(3),
      depth: z.number().int().min(6).max(24).default(16),
    }),
  },
  async ({ fen, lines, depth }) => {
    try {
      const a = await tutor.analyse(fen ?? game.fen, lines, depth);
      if (!a) return text("Stockfish is not available.");
      return text(
        `Evaluation: ${formatWhiteScore(a.lines[0].score, a.fen)} (White's view, depth ${a.depth})\n${describeAnalysis(a)}`,
      );
    } catch (e) {
      return errorResult(e);
    }
  },
);

server.registerTool(
  "check_threats",
  {
    description:
      "Hanging pieces and pins for both sides, and what the side NOT to move is threatening (found by letting them move twice).",
    inputSchema: z.object({}),
  },
  async () => {
    const pins = findPins(game.fen);
    return text(
      `${describeLoose(loosePieces(game.fen))}\n${pins.length ? `Pins:\n${describePins(pins)}\n` : ""}${describeThreat(await tutor.threat())}`,
    );
  },
);

server.registerTool(
  "try_move",
  {
    description:
      "Check a candidate move without playing it: the engine's verdict, the opponent's best answer and the tactic behind it, and anything the move leaves hanging or pinned. Use it before suggesting a move or explaining what one does. Defaults to the current position.",
    inputSchema: z.object({
      move: z.string().describe("The move in SAN, e.g. Nf3, exd5, O-O, e8=Q"),
      fen: z.string().optional(),
    }),
  },
  async ({ move, fen }) => {
    try {
      return text(await tutor.tryMove(move, fen));
    } catch (e) {
      return errorResult(e);
    }
  },
);

server.registerTool(
  "review_game",
  {
    description:
      "Review the student's game so far: move-quality counts, the turning points with the best moves and the tactics behind them, mistakes they took back, the themes of the game, the evaluation along the way, and their recurring patterns from earlier games.",
    inputSchema: z.object({}),
  },
  async () => text(tutor.reviewGame()),
);

server.registerTool(
  "student_profile",
  {
    description:
      "The student's recurring patterns over recent games: tactics they keep falling for and ones they keep missing, with examples.",
    inputSchema: z.object({ games: z.number().int().min(1).max(100).default(10) }),
  },
  async ({ games }) => text(tutor.profile.summary(games) ?? "Not enough history yet: no pattern has come up twice."),
);

server.registerTool(
  "review_last_move",
  {
    description: "Engine review of the student's last move: classification, how much it lost, the best move and line.",
    inputSchema: z.object({}),
  },
  async () => {
    const r = game.review;
    if (!r) return text("No reviewed move yet.");
    return {
      ...text(
        `${r.san}: ${r.classification} (${describeLoss(r)}, ${r.winPctLoss}% win chance). Best: ${r.bestSan} (${r.bestLine.join(" ")}). Eval ${r.evalBefore} -> ${r.evalAfter}.${r.refutation ? ` Refutation: ${r.refutation}.` : ""}${r.missed.length ? ` The best move had: ${r.missed.join(", ")}.` : ""}`,
      ),
      structuredContent: r as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "opening_info",
  {
    description:
      "Opening book lookup for the current game (Lichess opening names, ~3,900 lines): the named opening reached, ECO code, whether the position is still in book, where it left book, the book main line and the book moves from here with the openings they lead to.",
    inputSchema: z.object({}),
  },
  async () => {
    const s = game.openingStatus();
    const main = s.inBook ? game.book.mainLine(game.fen, 10) : [];
    return {
      content: [
        {
          type: "text",
          text: describeOpening(s, 20) + (main.length ? `\nBook main line from here: ${main.join(" ")}` : ""),
        },
      ],
      structuredContent: { ...s, mainLine: main } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "new_game",
  {
    description: "Start a new game. The student plays the given colour; the engine plays the other.",
    inputSchema: z.object({
      color: z.enum(["white", "black"]).default("white"),
      fen: z.string().optional().describe("Optional starting position in FEN, e.g. for a lesson position"),
      level: z.number().int().min(1).max(10).optional().describe("Engine strength 1-10"),
    }),
  },
  async ({ color, fen, level }) => {
    try {
      if (level) tutor.updateSettings({ level });
      speech.cancelQueued();
      await tutor.newGame(color === "white" ? "w" : "b", fen);
      inbox.clear();
      const state = stateResult();
      state.content.push({ type: "text", text: guide({ event: "new_game" }) });
      return state;
    } catch (e) {
      return errorResult(e);
    }
  },
);

server.registerTool(
  "continue_game",
  {
    description:
      "When the opponent is waiting for the coach (after a mistake, or in step-by-step mode), let it play its reply. Use this if the student says to carry on; normally they click Continue on the board.",
    inputSchema: z.object({}),
  },
  async () => {
    speech.cancelQueued();
    const ev = await tutor.continue();
    inbox.clear();
    return text(ev.text);
  },
);

server.registerTool(
  "take_back",
  {
    description: "Take back the student's last move (and the engine's reply) so they can try again.",
    inputSchema: z.object({}),
  },
  async () => {
    speech.cancelQueued();
    const ev = await tutor.takeback();
    inbox.clear();
    return text(ev.text);
  },
);

server.registerTool(
  "rewind",
  {
    description:
      "Rewind the game to an earlier position so the student can try again from there. `ply` is the number of half-moves to keep: 0 = the start, 1 = after White's first move, 2 = after Black's first move, and so on (to retry White's move N use ply 2*(N-1); Black's move N, ply 2*N-1). If that leaves the engine to move, it plays.",
    inputSchema: z.object({ ply: z.number().int().min(0) }),
  },
  async ({ ply }) => {
    speech.cancelQueued();
    const ev = await tutor.rewind(ply);
    inbox.clear();
    return text(ev.text);
  },
);

server.registerTool(
  "settings",
  {
    description: `View or change settings: engine strength (${LEVELS.map((l) => `${l.level} ${l.label}`).join(", ")}), coaching mode, and what the board shows.`,
    inputSchema: SettingsSchema,
  },
  async (s) => {
    applySettings(s);
    const cur = game.settings;
    return text(
      `Engine: ${game.engineName}, level ${cur.level} (${levelInfo(cur.level).label}). Coach mode: ${cur.coachMode}. Let me think first: ${cur.thinkFirst ? "on" : "off"}. Board shows book line: ${cur.showBook}, eval bar: ${cur.showEval}. Reading aloud: ${cur.speak ? `on (${cur.voice}, ${cur.speed}x, ${speech.status})` : "off"}.`,
    );
  },
);

const squareRe = /^[a-h][1-8]$/;
server.registerTool(
  "coach_say",
  {
    description: COACH_SAY_DESCRIPTION,
    inputSchema: z.object({
      message: z.string(),
      arrows: z
        .array(
          z.object({ from: z.string().regex(squareRe), to: z.string().regex(squareRe), color: z.string().optional() }),
        )
        .optional(),
      highlights: z.array(z.object({ square: z.string().regex(squareRe), color: z.string().optional() })).optional(),
      lines: z
        .array(
          z.object({
            title: z
              .string()
              .max(60)
              .describe("The button's label. Don't give a move away, e.g. \"See what this allows\""),
            moves: z
              .array(z.string())
              .min(1)
              .max(MAX_LINE_PLIES)
              .describe('Both sides\' moves in order, in SAN, e.g. ["Kh2", "Rg5", "Re5", "Rxg6"]'),
            ply: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe(
                "Start after this many half-moves of the game instead of from the current position. White's move N starts from ply 2*(N-1), Black's from 2*N-1",
              ),
          }),
        )
        .max(3)
        .optional()
        .describe("Lines the student can play through on the board, without changing the game"),
      plan: z
        .string()
        .max(160)
        .optional()
        .describe(
          "A long-term plan you suggest to the student, in one sentence of at most 20 words. Stays beside the board until you change it. Only when an event says a plan is needed, or they ask for one: at other times it's ignored. The message must say what the plan is and why: they haven't seen it before",
        ),
      studentsOwnPlan: z
        .boolean()
        .optional()
        .describe("True only if the student told you this plan in their own words. Otherwise it's your suggestion"),
    }),
  },
  async ({ message, arrows, highlights, lines, plan, studentsOwnPlan }) => {
    // Worked out before waiting for the inbox: they belong to the position the coach was looking at.
    const shown: { line: ShownLine; fromCurrent: boolean }[] = [];
    const problems: string[] = [];
    for (const l of lines ?? []) {
      try {
        const start = l.ply === undefined ? game.fen : game.fenAt(l.ply);
        shown.push({ line: buildLine(start, l.moves, l.title, game.playerColor), fromCurrent: l.ply === undefined });
      } catch (e) {
        problems.push(`the line "${l.title}" doesn't work: ${(e as Error).message}`);
      }
    }
    const working = inbox.working;
    const verdict = await inbox.comment();
    if (!verdict.show && verdict.latest === null)
      return text("NOT shown: the student has moved on, and nothing needs a comment now. End your turn.");
    if (!verdict.show)
      return text(
        `NOT shown: the student has moved on since the event you were answering. Don't comment on the old position. Call coach_say again about this latest event instead:\n\n${verdict.latest}`,
      );
    // Arrows and highlights only make sense on the position they were chosen for.
    // Lines from the current position go too if the student has moved; ones from a given ply still hold.
    const kept = shown.filter((s) => !verdict.moved || !s.fromCurrent).map((s) => s.line);
    if (verdict.takenBack?.line) kept.push(verdict.takenBack.line);
    if (verdict.moved) game.say(message, undefined, undefined, kept);
    else game.say(message, arrows as Arrow[] | undefined, highlights as Highlight[] | undefined, kept);
    // A plan is for the long run: outside a conversation with the student, it only changes when one is due.
    const newPlan = plan?.trim();
    const planAllowed = working !== "event" || studentsOwnPlan || game.planDue() !== null;
    if (newPlan && planAllowed) game.setPlan(newPlan, studentsOwnPlan);
    if (newPlan && !planAllowed && newPlan !== game.plan?.text)
      problems.push(
        game.plan
          ? `the plan beside the board stays "${game.plan.text}", as it isn't time for a new one`
          : "no plan was set, as it's too early for one",
      );
    prefetchSpeech(message);
    if (verdict.takenBack)
      return text(
        `Shown on the board. The student had already taken ${verdict.takenBack.move} back, so your comment is there to explain why it didn't work${verdict.takenBack.line ? ", with a line they can play through" : ""}. Don't comment on the take back as well: wait for their next move.`,
      );
    return text(
      problems.length
        ? `Shown on the board, except: ${problems.join("; ")}. Don't repeat the message.`
        : "Shown on the board.",
    );
  },
);

// ---- App-only tools (called by the board view, hidden from the model) -----
const appOnly = { ui: { resourceUri: BOARD_URI, visibility: ["app"] } };

registerAppTool(
  server,
  "ui_state",
  { description: "Board UI: get state", inputSchema: z.object({}), _meta: appOnly },
  async () => stateResult(),
);

registerAppTool(
  server,
  "ui_move",
  {
    description: "Board UI: the student makes a move",
    inputSchema: z.object({ from: z.string(), to: z.string(), promotion: z.string().optional() }),
    _meta: appOnly,
  },
  async ({ from, to, promotion }) => {
    try {
      await handlePlayerMove(from, to, promotion);
      return stateResult();
    } catch (e) {
      return errorResult(e);
    }
  },
);

registerAppTool(
  server,
  "ui_new_game",
  { description: "Board UI: start a new game", inputSchema: z.object({ color: z.enum(["w", "b"]) }), _meta: appOnly },
  async ({ color }) => {
    await handleNewGame(color);
    return stateResult();
  },
);

registerAppTool(
  server,
  "ui_continue",
  { description: "Board UI: let the waiting opponent reply", inputSchema: z.object({}), _meta: appOnly },
  async () => {
    await handleContinue();
    return stateResult();
  },
);

registerAppTool(
  server,
  "ui_takeback",
  { description: "Board UI: take back", inputSchema: z.object({}), _meta: appOnly },
  async () => {
    await handleRewind();
    return stateResult();
  },
);

registerAppTool(
  server,
  "ui_rewind",
  { description: "Board UI: rewind to a ply", inputSchema: z.object({ ply: z.number().int().min(0) }), _meta: appOnly },
  async ({ ply }) => {
    await handleRewind(ply);
    return stateResult();
  },
);

registerAppTool(
  server,
  "ui_explore",
  { description: "Board UI: try a move away from the game", inputSchema: ExploreSchema, _meta: appOnly },
  async ({ fen, move }) => {
    try {
      const r = await tutor.explore(fen, move);
      return { ...text(r.verdict), structuredContent: r as unknown as Record<string, unknown> };
    } catch (e) {
      return errorResult(e);
    }
  },
);

registerAppTool(
  server,
  "ui_clue",
  { description: "Board UI: a clue about the best move", inputSchema: ClueSchema, _meta: appOnly },
  async ({ fen, step }) => {
    try {
      const r = await tutor.clue(fen, step);
      return { ...text(r.text), structuredContent: r as unknown as Record<string, unknown> };
    } catch (e) {
      return errorResult(e);
    }
  },
);

registerAppTool(
  server,
  "ui_end",
  { description: "Board UI: offer a draw, or resign", inputSchema: EndSchema, _meta: appOnly },
  async ({ how }) => {
    try {
      await handleEnd(how);
      return stateResult();
    } catch (e) {
      return errorResult(e);
    }
  },
);

registerAppTool(
  server,
  "ui_settings",
  { description: "Board UI: change settings", inputSchema: SettingsSchema, _meta: appOnly },
  async (s) => {
    applySettings(s);
    return stateResult();
  },
);

registerAppTool(
  server,
  "ui_speech",
  {
    description: "Board UI: audio for part of a coach message",
    inputSchema: z.object({ id: z.number().int(), part: z.number().int().default(0) }),
    _meta: appOnly,
  },
  async ({ id, part }) => {
    try {
      const wav = await speechFor(id, part);
      return { content: [{ type: "text", text: "audio/wav" }], structuredContent: { wav: wav.toString("base64") } };
    } catch (e) {
      return errorResult(e);
    }
  },
);

registerAppResource(server, "Chess board", BOARD_URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
  contents: [{ uri: BOARD_URI, mimeType: RESOURCE_MIME_TYPE, text: await fs.readFile(BOARD_HTML, "utf-8") }],
}));

// ---- Localhost board server (browser mode) --------------------------------
// Bound to 127.0.0.1 and gated by a per-process random token, so other web
// pages on this machine can't inject moves (and therefore prompts) into Claude.
function checkRequest(req: http.IncomingMessage, port: number): boolean {
  const host = req.headers.host ?? "";
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  const url = new URL(req.url ?? "/", `http://${host}`);
  const given = String(req.headers["x-chess-token"] ?? url.searchParams.get("token") ?? "");
  const a = Buffer.from(given),
    b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(host.split(":")[1]) === port;
}

/** A JSON object request body (anything else becomes {}); each route checks its own fields. */
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Error("too large");
  }
  const value: unknown = body ? JSON.parse(body) : {};
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function startHttp(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const actualPort = (srv.address() as { port: number }).port;
      const send = (status: number, body: unknown, type = "application/json") => {
        res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
        res.end(type === "application/json" ? JSON.stringify(body) : body);
      };
      if (!checkRequest(req, actualPort)) return send(403, { error: "forbidden" });
      const url = new URL(req.url ?? "/", "http://x");
      try {
        if (req.method === "GET" && url.pathname === "/") {
          return send(200, await fs.readFile(BOARD_HTML, "utf-8"), "text/html; charset=utf-8");
        }
        if (req.method === "GET" && url.pathname === "/api/state") return send(200, game.snapshot());
        if (req.method === "GET" && url.pathname === "/api/events") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
          });
          res.write(`retry: 1000\ndata: ${game.version}\n\n`);
          listeners.add(res);
          req.on("close", () => listeners.delete(res));
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/speech") {
          const wav = await speechFor(Number(url.searchParams.get("id")), Number(url.searchParams.get("part") ?? 0));
          res.writeHead(200, {
            "content-type": "audio/wav",
            "content-length": wav.length,
            "cache-control": "private, max-age=3600",
          });
          return res.end(wav);
        }
        if (req.method === "POST" && url.pathname === "/api/move") {
          const { from, to, promotion } = await readJson(req);
          await handlePlayerMove(String(from), String(to), promotion ? String(promotion) : undefined);
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/new") {
          const { color } = await readJson(req);
          await handleNewGame(color === "b" ? "b" : "w");
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/ask") {
          const { text, exploring } = await readJson(req);
          await handleQuestion(String(text).slice(0, 2000), ExploringSchema.optional().parse(exploring));
          return send(200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/api/hint") {
          await handleHint();
          return send(200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/api/explore") {
          const { fen, move } = ExploreSchema.parse(await readJson(req));
          return send(200, await tutor.explore(fen, move));
        }
        if (req.method === "POST" && url.pathname === "/api/clue") {
          const { fen, step } = ClueSchema.parse(await readJson(req));
          return send(200, await tutor.clue(fen, step));
        }
        if (req.method === "POST" && url.pathname === "/api/end") {
          await handleEnd(EndSchema.parse(await readJson(req)).how);
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/settings") {
          const parsed = SettingsSchema.safeParse(await readJson(req));
          if (!parsed.success) return send(400, { error: "invalid settings" });
          applySettings(parsed.data);
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/continue") {
          await handleContinue();
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/takeback") {
          await handleRewind();
          return send(200, game.snapshot());
        }
        if (req.method === "POST" && url.pathname === "/api/rewind") {
          const ply = Number((await readJson(req)).ply);
          if (!Number.isInteger(ply) || ply < 0) return send(400, { error: "invalid ply" });
          await handleRewind(ply);
          return send(200, game.snapshot());
        }
        return send(404, { error: "not found" });
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
    });
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve((srv.address() as { port: number }).port));
  });
}

let port: number;
try {
  port = await startHttp(PREFERRED_PORT);
} catch {
  port = await startHttp(0); // preferred port busy (e.g. another client also running this server)
}
boardUrl = `http://127.0.0.1:${port}/?token=${TOKEN}`;
log(`board at ${boardUrl}`);

await server.connect(new StdioServerTransport());
log("MCP server connected over stdio");

const shutdown = () => {
  tutor.engine?.quit();
  speech.stop();
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
