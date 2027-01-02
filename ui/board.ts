/// <reference types="vite/client" />
// Board view. Runs in two modes:
//  - browser: served by the MCP server on 127.0.0.1 with ?token=…; talks to /api/*
//  - MCP App: rendered by the host in a sandboxed iframe; talks via app-only tools
import { App } from "@modelcontextprotocol/ext-apps";
import { Chess, type Square } from "chess.js";
import type { Arrow, GameSnapshot, Settings } from "../src/game.js";
import { LEVELS } from "../src/levels.js";
import type { Explored, LinePly, ShownLine } from "../src/lines.js";
import { hasMateInOne, wastesWin } from "../src/warnings.js";

// cburnett piece set (Colin M.L. Burnett; GPLv2+ / BSD / CC BY-SA 3.0), via lichess-org/lila.
// Inlined into the bundle so the board works offline and in sandboxed MCP App hosts.
const PIECE_SVG = import.meta.glob("./pieces/*.svg", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const pieceSvg = (color: "w" | "b", type: string) => PIECE_SVG[`./pieces/${color}${type.toUpperCase()}.svg`] ?? "";

interface Clue {
  text: string;
  square: Square | null;
}

interface Backend {
  name: string;
  pollMs: number;
  state(): Promise<GameSnapshot>;
  move(from: string, to: string): Promise<GameSnapshot>;
  newGame(color: "w" | "b"): Promise<GameSnapshot>;
  takeback(): Promise<GameSnapshot>;
  /** Let the opponent play the reply it's holding while the coach comments. */
  continue(): Promise<GameSnapshot>;
  rewind(ply: number): Promise<GameSnapshot>;
  settings(s: Partial<Settings>): Promise<GameSnapshot>;
  ask(text: string, s: GameSnapshot, exploring?: { ply: number; moves: string[] }): Promise<string>;
  hint(s: GameSnapshot): Promise<string>;
  /** Offer a draw, or resign. If the draw is declined, the game just carries on. */
  end(how: "draw" | "resign"): Promise<GameSnapshot>;
  /** A clue about the best move: what to look for (1), then which piece (2). */
  clue(fen: string, step: 1 | 2): Promise<Clue>;
  /** Try a move (or, without one, the best move) in any position, leaving the game alone. */
  explore(fen: string, move?: Sq): Promise<Explored>;
  /** A playable URL for one part (sentence) of a coach message's audio. */
  speechUrl(id: number, part: number, voiceKey: string): Promise<string>;
  /** Call `onChange` whenever the server's state changes (push), if supported. */
  subscribe?(onChange: () => void): void;
  /** Open a link outside the board (MCP App hosts sandbox the view, so links go through the host). */
  openLink?(url: string): void;
}

function browserBackend(token: string): Backend {
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-chess-token": token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? res.statusText);
    return json;
  };
  return {
    name: "Browser board · moves are pushed to Claude Code",
    pollMs: 3000, // fallback only: changes are pushed via subscribe()
    state: () => call("/api/state"),
    move: (from, to) => call("/api/move", { from, to }),
    newGame: (color) => call("/api/new", { color }),
    takeback: () => call("/api/takeback", {}),
    continue: () => call("/api/continue", {}),
    rewind: (ply) => call("/api/rewind", { ply }),
    settings: (s) => call("/api/settings", s),
    ask: async (text, _s, exploring) => {
      await call("/api/ask", { text, exploring });
      return "Sent to your coach.";
    },
    hint: async () => {
      await call("/api/hint", {});
      return "Asked your coach for a hint.";
    },
    end: (how) => call("/api/end", { how }),
    clue: (fen, step) => call("/api/clue", { fen, step }),
    explore: (fen, move) => call("/api/explore", { fen, move }),
    // <audio> can't send headers, so the token goes in the query string (the server accepts either).
    // voiceKey (voice + speed) is only there so the browser's cached audio changes with the settings.
    speechUrl: async (id, part, voiceKey) =>
      `/api/speech?id=${id}&part=${part}&v=${encodeURIComponent(voiceKey)}&token=${encodeURIComponent(token)}`,
    // EventSource can't send headers either; it reconnects by itself if the server restarts.
    subscribe: (onChange) => {
      new EventSource(`/api/events?token=${encodeURIComponent(token)}`).onmessage = onChange;
    },
  };
}

async function appBackend(): Promise<Backend> {
  const app = new App({ name: "Chess Tutor Board", version: "0.2.0" });
  let initial: GameSnapshot | null = null;
  app.ontoolresult = (r) => {
    if (r.structuredContent) initial = r.structuredContent as unknown as GameSnapshot;
  };
  await app.connect();
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await app.callServerTool({ name, arguments: args });
    const msg = r.content?.find((c) => c.type === "text");
    if (r.isError) throw new Error(msg && "text" in msg ? msg.text : "Tool error");
    return r.structuredContent as unknown as GameSnapshot;
  };
  // Keep Claude's view of the game current, so it knows the position the next time the user writes.
  const syncContext = (s: GameSnapshot) =>
    app
      .updateModelContext({
        content: [{ type: "text", text: `Chess board state: ${s.status} FEN ${s.fen}. Moves: ${s.history.join(" ")}` }],
      })
      .catch(() => {});
  const withSync = async (p: Promise<GameSnapshot>) => {
    const s = await p;
    syncContext(s);
    return s;
  };
  const ask = async (text: string, s: GameSnapshot, exploring?: { ply: number; moves: string[] }) => {
    await syncContext(s);
    const where = exploring ? `; exploring from half-move ${exploring.ply}: ${exploring.moves.join(" ") || "-"}` : "";
    const r = await app.sendMessage({
      role: "user",
      content: [
        { type: "text", text: `${text}\n\n(Position: ${s.fen}; moves: ${s.history.join(" ") || "none"}${where})` },
      ],
    });
    return r.isError ? "Claude didn't accept the message." : "Sent. You may need to confirm it in the chat.";
  };
  return {
    name: "MCP App board",
    pollMs: 2000,
    state: async () => {
      const s = initial;
      initial = null;
      return s ?? tool("ui_state");
    },
    move: (from, to) => withSync(tool("ui_move", { from, to })),
    newGame: (color) => withSync(tool("ui_new_game", { color })),
    takeback: () => withSync(tool("ui_takeback")),
    continue: () => withSync(tool("ui_continue")),
    rewind: (ply) => withSync(tool("ui_rewind", { ply })),
    settings: (s) => tool("ui_settings", s),
    ask,
    hint: (s) => ask("Can I have a hint?", s),
    end: (how) => withSync(tool("ui_end", { how })),
    clue: async (fen, step) => (await tool("ui_clue", { fen, step })) as unknown as Clue,
    explore: async (fen, move) => (await tool("ui_explore", { fen, move })) as unknown as Explored,
    openLink: (url) => void app.openLink({ url }).catch(() => {}),
    speechUrl: async (id, part) => {
      const r = await app.callServerTool({ name: "ui_speech", arguments: { id, part } });
      if (r.isError) throw new Error("speech unavailable");
      return `data:audio/wav;base64,${(r.structuredContent as { wav: string }).wav}`;
    },
  };
}

// ---- helpers -------------------------------------------------------------------
const FILES = "abcdefgh";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const boardEl = $("board"),
  arrowsEl = document.getElementById("arrows") as unknown as SVGSVGElement;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const ENGINE_THINK_MS = [450, 1100]; // pause before the opponent's reply appears
const SLIDE_MS = 260;

type Sq = { from: string; to: string };
type Pieces = Map<string, { color: "w" | "b"; type: string }>;

let backend: Backend;
let state: GameSnapshot | null = null;
let selected: string | null = null;
let busy = false;
/** Waiting for a coach message with an id above this (null: not waiting). Ids rather than a count,
 * because the server keeps only the last 50 messages, so in a long game the count stops growing. */
let awaitingCoach: number | null = null;
const lastCoachId = (s: GameSnapshot) => s.coach.at(-1)?.id ?? 0;
const coachReplied = (s: GameSnapshot, afterId: number) => lastCoachId(s) > afterId;
let coachTimer: ReturnType<typeof setTimeout> | undefined;
let previewArrow: Arrow | null = null; // hovering a book move
/** Ply being browsed (0 = start position), or null when showing the live game. */
let viewPly: number | null = null;

/** Moves on the board that aren't part of the game: a line being shown, or the student exploring. */
interface Branch {
  title: string;
  startFen: string;
  /** Half-moves of the real game before the branch starts; null for a line that doesn't say. */
  ply: number | null;
  plies: LinePly[];
  /** Half-moves of the branch on the board. */
  at: number;
  /** How the line ends, once it's been played through. */
  result: string | null;
  /** The student is choosing the moves (rather than watching a line). */
  exploring: boolean;
  /** The real position when this opened: if the game changes, the branch closes. */
  gameFen: string;
}
let branch: Branch | null = null;
let playTimer: ReturnType<typeof setTimeout> | undefined;
/** Clues given while exploring, by position: the next press gives away a little more. */
const clues = new Map<string, { step: 1 | 2; text: string; square: Square | null }>();
let exploreBusy = false;
let exploreNote = "";
/** Moves tried while exploring, by the position they were tried in. */
const tried = new Map<string, Explored[]>();
const LINE_STEP_MS = 1300;

const THEMES: Record<string, [string, string]> = {
  brown: ["#f0d9b5", "#b58863"],
  grey: ["#eeeeee", "#9e9e9e"],
  green: ["#eeeed2", "#769656"],
  blue: ["#dee3e6", "#8ca2ad"],
};

function applyTheme(name: string) {
  if (!THEMES[name]) name = "brown";
  const [light, dark] = THEMES[name];
  document.documentElement.style.setProperty("--light", light);
  document.documentElement.style.setProperty("--dark", dark);
  for (const b of $("theme").querySelectorAll<HTMLElement>(".swatch"))
    b.classList.toggle("active", b.dataset.theme === name);
  store("chess-tutor-theme", name);
}

/** localStorage, where the host allows it (sandboxed MCP App views may not). */
function store(key: string, value?: string): string | null {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

let showHints = store("chess-tutor-hints") !== "off";
let soundOn = store("chess-tutor-sounds") !== "off";

// ---- move sounds ----------------------------------------------------------------------
// Made with Web Audio rather than sound files: a filtered noise burst for the wooden "tock"
// of a piece landing, sine tones for check and the end of the game.
let audioCtx: AudioContext | null = null;
function ctx(): AudioContext | null {
  if (!soundOn) return null;
  try {
    audioCtx ??= new AudioContext();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    return audioCtx;
  } catch {
    return null;
  }
}

/** A piece landing on the board. */
function tock(at: number, { pitch = 1, volume = 0.5 } = {}) {
  const a = ctx();
  if (!a) return;
  const t = a.currentTime + at;
  const len = Math.floor(a.sampleRate * 0.08);
  const buf = a.createBuffer(1, len, a.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 6;
  const noise = a.createBufferSource();
  noise.buffer = buf;
  const band = a.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = 1300 * pitch;
  band.Q.value = 2.2;
  const g = a.createGain();
  g.gain.setValueAtTime(volume * 1.6, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
  noise.connect(band).connect(g).connect(a.destination);
  noise.start(t);
  // the body of the sound: a short low thump
  const osc = a.createOscillator();
  osc.frequency.setValueAtTime(220 * pitch, t);
  osc.frequency.exponentialRampToValueAtTime(90 * pitch, t + 0.07);
  const og = a.createGain();
  og.gain.setValueAtTime(volume * 0.5, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
  osc.connect(og).connect(a.destination);
  osc.start(t);
  osc.stop(t + 0.1);
}

/** Soft bell tones: `notes` in Hz, one after another. */
function chime(at: number, notes: number[], { gap = 0.12, volume = 0.12, decay = 0.6 } = {}) {
  const a = ctx();
  if (!a) return;
  notes.forEach((f, i) => {
    const t = a.currentTime + at + i * gap;
    for (const [mult, vol] of [
      [1, 1],
      [2.01, 0.25],
    ] as const) {
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.value = f * mult;
      const g = a.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(volume * vol, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0005, t + decay);
      osc.connect(g).connect(a.destination);
      osc.start(t);
      osc.stop(t + decay + 0.05);
    }
  });
}

type MoveKind = { capture?: boolean; castle?: boolean; check?: boolean; mate?: boolean };
const kindOfSan = (san: string): MoveKind => ({
  capture: san.includes("x"),
  castle: san.startsWith("O-O"),
  check: san.includes("+"),
  mate: san.includes("#"),
});

function moveSound(k: MoveKind, delay = 0) {
  if (k.castle) {
    tock(delay, { pitch: 0.95 });
    tock(delay + 0.11, { pitch: 1.05 });
  } else if (k.capture) {
    tock(delay, { pitch: 0.8, volume: 0.75 });
    tock(delay + 0.045, { pitch: 1.25, volume: 0.35 });
  } else tock(delay);
  if (k.check && !k.mate) chime(delay + 0.08, [988], { volume: 0.09, decay: 0.45 });
}

function gameOverSound(s: GameSnapshot, delay = 0.25) {
  const won =
    /wins/.test(s.status) && s.status.startsWith(s.playerColor === "w" ? "Checkmate. White" : "Checkmate. Black");
  const lost = /wins/.test(s.status) && !won;
  chime(delay, won ? [523, 659, 784, 1047] : lost ? [523, 466, 392] : [523, 659, 523], {
    gap: 0.16,
    volume: 0.1,
    decay: 0.9,
  });
}

// ---- tooltips ----------------------------------------------------------------------
// Any element with data-tip (trusted HTML written by this file; dynamic text is escaped)
// gets a styled tooltip. Pieces on the board get a computed one (see pieceHint).
const tipEl = $("tip");
let tipFor: Element | null = null;
let tipTimer: ReturnType<typeof setTimeout> | undefined;

function showTip(anchor: Element, html: string, opts: { side?: "below" | "right" } = {}) {
  tipFor = anchor;
  tipEl.innerHTML = html;
  tipEl.classList.add("show");
  const r = anchor.getBoundingClientRect(),
    t = tipEl.getBoundingClientRect();
  const vw = window.innerWidth,
    vh = window.innerHeight,
    gap = 8;
  let x: number, y: number;
  if (opts.side === "right" && r.right + gap + t.width < vw - 8) {
    x = r.right + gap;
    y = Math.min(Math.max(8, r.top + r.height / 2 - t.height / 2), vh - t.height - 8);
  } else {
    x = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), vw - t.width - 8);
    y = r.bottom + gap + t.height < vh - 8 ? r.bottom + gap : r.top - gap - t.height;
  }
  tipEl.style.left = `${x}px`;
  tipEl.style.top = `${y}px`;
}

function hideTip() {
  clearTimeout(tipTimer);
  tipFor = null;
  tipEl.classList.remove("show");
}

document.addEventListener("mouseover", (e) => {
  const target = (e.target as Element).closest?.("[data-tip]");
  if (target === tipFor) return;
  if (!target) {
    if (tipFor && !boardEl.contains(tipFor)) hideTip();
    return;
  }
  clearTimeout(tipTimer);
  const quick = tipEl.classList.contains("show"); // moving between tips: switch at once
  tipTimer = setTimeout(
    () => {
      if (target.isConnected) showTip(target, (target as HTMLElement).dataset.tip!);
    },
    quick ? 0 : 280,
  );
});
document.addEventListener("mousedown", hideTip);
document.addEventListener("scroll", hideTip, true);

// ---- piece hints --------------------------------------------------------------------
const PIECE_NAME: Record<string, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
let hintFen = "",
  hintBoard: Chess | null = null;

function boardFor(fen: string): Chess | null {
  if (fen !== hintFen) {
    hintFen = fen;
    try {
      hintBoard = new Chess(fen);
    } catch {
      hintBoard = null;
    }
  }
  return hintBoard;
}

function listPieces(b: Chess, squares: Square[]): string {
  return squares
    .map((sq) => ({ sq, p: b.get(sq)! }))
    .sort((a, c) => VALUE[a.p.type] - VALUE[c.p.type])
    .map(({ sq, p }) => `${PIECE_NAME[p.type]} <b>${sq}</b>`)
    .join(", ");
}

/** What attacks and defends the piece on `sq`, with the squares outlined on the board. */
function pieceHint(sq: string, fen: string, el: HTMLElement) {
  if (!state || !showHints) return;
  const b = boardFor(fen);
  const p = b?.get(sq as Square);
  if (!b || !p) return;
  const enemy = p.color === "w" ? "b" : "w";
  const attackers = b.attackers(sq as Square, enemy);
  const defenders = p.type === "k" ? [] : b.attackers(sq as Square, p.color);
  const mine = p.color === state.playerColor;
  const name = PIECE_NAME[p.type];
  const cheapest = Math.min(...attackers.map((a) => VALUE[b.get(a)!.type] || 99));

  let html = `<span class="t-head">${mine ? "Your" : "Opponent's"} ${name} on ${sq}${p.type === "k" ? "" : ` <span class="t-muted">· worth ${VALUE[p.type]}</span>`}</span>`;
  html += attackers.length
    ? `<span class="t-bad">Attacked by</span> ${listPieces(b, attackers)}<br>`
    : `<span class="t-muted">Not attacked</span><br>`;
  if (p.type !== "k") {
    html += defenders.length
      ? `<span class="t-good">Defended by</span> ${listPieces(b, defenders)}`
      : `<span class="t-muted">Not defended</span>`;
  }
  if (p.type === "k") {
    if (attackers.length) html += `<span class="t-warn">In check!</span>`;
  } else if (attackers.length && !defenders.length) {
    html += mine
      ? `<span class="t-warn">⚠ Hanging: it can be taken for free.</span>`
      : `<span class="t-warn" style="color:var(--good)">✓ Hanging: you can take it for free.</span>`;
  } else if (attackers.length && cheapest < VALUE[p.type]) {
    html += mine
      ? `<span class="t-warn">⚠ Attacked by a cheaper piece: being taken would lose material even though it's defended.</span>`
      : `<span class="t-warn" style="color:var(--good)">✓ You attack it with a cheaper piece: taking it wins material.</span>`;
  } else if (attackers.length > defenders.length) {
    html += `<span class="t-warn" style="color:var(--orange)">More attackers than defenders: count the exchanges carefully.</span>`;
  } else if (!defenders.length && mine && p.type !== "p") {
    html += `<br><span class="t-muted">Loose pieces (undefended) are easy targets for forks.</span>`;
  }

  clearBoardMarks();
  el.classList.add("focus");
  for (const a of attackers) sqEl(a)?.classList.add("att");
  for (const d of defenders) sqEl(d)?.classList.add("def");
  showTip(el, html, { side: "right" });
}

const sqEl = (sq: string) => boardEl.querySelector<HTMLElement>(`.sq[data-sq="${sq}"]`);
function clearBoardMarks() {
  for (const e of boardEl.querySelectorAll(".att, .def, .focus")) e.classList.remove("att", "def", "focus");
}

/** Showing something other than the live position. */
const isBrowsing = () => branch !== null || (viewPly !== null && !!state && viewPly < state.plies.length);

/** Show "Coach is thinking…" until a coach message newer than `afterId` arrives, or give up after 90s. */
function waitForCoach(afterId: number) {
  awaitingCoach = afterId;
  clearTimeout(coachTimer);
  coachTimer = setTimeout(() => {
    awaitingCoach = null;
    setThinking("");
  }, 90_000);
}

function parseFen(fen: string): Pieces {
  const out: Pieces = new Map();
  fen
    .split(" ")[0]
    .split("/")
    .forEach((row, r) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) {
          f += Number(ch);
          continue;
        }
        out.set(`${FILES[f]}${8 - r}`, { color: ch === ch.toUpperCase() ? "w" : "b", type: ch.toLowerCase() });
        f++;
      }
    });
  return out;
}

/** Apply a move to a parsed board for display only (castling, en passant and promotion included). */
function previewMove(pieces: Pieces, { from, to }: Sq) {
  const p = pieces.get(from);
  if (!p) return;
  const df = FILES.indexOf(to[0]) - FILES.indexOf(from[0]);
  if (p.type === "k" && Math.abs(df) === 2) {
    const rank = from[1],
      rookFrom = `${df > 0 ? "h" : "a"}${rank}`,
      rookTo = `${df > 0 ? "f" : "d"}${rank}`;
    const rook = pieces.get(rookFrom);
    if (rook) {
      pieces.delete(rookFrom);
      pieces.set(rookTo, rook);
    }
  }
  if (p.type === "p" && df !== 0 && !pieces.has(to)) pieces.delete(`${to[0]}${from[1]}`); // en passant
  pieces.delete(from);
  pieces.set(to, to[1] === "1" || to[1] === "8" ? { ...p, type: p.type === "p" ? "q" : p.type } : p);
}

function squareOrder(flip: boolean): string[] {
  const sqs: string[] = [];
  for (let r = 0; r < 8; r++)
    for (let f = 0; f < 8; f++) {
      const rank = flip ? r + 1 : 8 - r,
        file = flip ? 7 - f : f;
      sqs.push(`${FILES[file]}${rank}`);
    }
  return sqs;
}

/** Column/row of a square as displayed. */
function displayPos(sq: string, flip: boolean): [number, number] {
  const f = FILES.indexOf(sq[0]),
    r = 8 - Number(sq[1]);
  return flip ? [7 - f, 7 - r] : [f, r];
}

/** Numbered move list as HTML; `cls(i)` gives a class per ply. */
function movesHtml(sans: string[], cls: (ply: number) => string = () => ""): string {
  return sans
    .map((san, i) => `<span class="${cls(i)}">${i % 2 === 0 ? `${i / 2 + 1}.` : ""}${esc(san)}</span>`)
    .join(" ");
}

// ---- rendering -------------------------------------------------------------------

/**
 * Render the current state.
 *  preview: show the player's move immediately, before the server has answered
 *  animate: slide the piece of this move into place (the opponent's reply)
 */
function render(opts: { preview?: Sq; animate?: Sq | null; thinking?: boolean } = {}) {
  if (!state) return;
  const s = state;
  if (viewPly !== null && viewPly >= s.plies.length) viewPly = null; // caught up with the game
  if (branch && branch.gameFen !== s.fen) closeBranch(); // the game moved on
  const browsing = isBrowsing();
  const flip = s.playerColor === "b";
  const viewed: { from: Square; to: Square; san: string; fen: string; eval?: string | null } | null | undefined = branch
    ? branch.at > 0
      ? branch.plies[branch.at - 1]
      : null
    : browsing
      ? viewPly! > 0
        ? s.plies[viewPly! - 1]
        : null
      : undefined;
  const shownFen = browsing ? (viewed?.fen ?? branch?.startFen ?? s.startFen) : s.fen;
  const pieces = parseFen(shownFen);
  if (opts.preview) previewMove(pieces, opts.preview);
  const lastMove = browsing ? (viewed ? { from: viewed.from, to: viewed.to } : null) : (opts.preview ?? s.lastMove);
  const targets = selected && !opts.preview ? (legalTargets()[selected] ?? []) : [];
  const hl = new Map<string, string>(browsing ? [] : s.highlights.map((h) => [h.square, h.color ?? "#e05a4a"]));
  boardEl.classList.toggle("browsing", browsing && !branch);
  boardEl.classList.toggle("exploring", branch !== null);

  for (const e of boardEl.querySelectorAll(".sq")) e.remove();
  if (tipFor && boardEl.contains(tipFor)) hideTip();
  squareOrder(flip).forEach((sq, i) => {
    const el = document.createElement("div");
    const fileIdx = FILES.indexOf(sq[0]),
      rank = Number(sq[1]);
    // fileIdx counts from 0 and rank from 1, so a1 (0 + 1) is odd: odd squares are the dark ones.
    el.className = `sq ${(fileIdx + rank) % 2 === 1 ? "dark" : "light"}`;
    el.dataset.sq = sq;
    if (lastMove && (lastMove.from === sq || lastMove.to === sq)) el.classList.add("last");
    if (selected === sq) el.classList.add("sel");
    if (branch?.exploring && clues.get(shownFen)?.square === sq) el.classList.add("clue");
    if (hl.has(sq)) {
      el.classList.add("hl");
      el.style.setProperty("--hl", hl.get(sq)!);
    }
    const p = pieces.get(sq);
    if (p) {
      const piece = document.createElement("div");
      piece.className = `piece ${p.color}`;
      piece.innerHTML = pieceSvg(p.color, p.type); // our own bundled SVG files
      el.appendChild(piece);
    }
    if (targets.includes(sq)) {
      const m = document.createElement("div");
      m.className = p ? "ring" : "dot";
      el.appendChild(m);
    }
    if (i % 8 === 0) el.insertAdjacentHTML("beforeend", `<span class="coord rank">${rank}</span>`);
    if (i >= 56) el.insertAdjacentHTML("beforeend", `<span class="coord file">${sq[0]}</span>`);
    el.onclick = () => onSquare(sq);
    if (p && !opts.preview) {
      el.onmouseenter = () => pieceHint(sq, shownFen, el);
      // Hide this square's tip, but don't cancel one that's about to appear for the next element.
      el.onmouseleave = () => {
        clearBoardMarks();
        if (tipFor === el) {
          tipFor = null;
          tipEl.classList.remove("show");
        }
      };
    }
    boardEl.insertBefore(el, arrowsEl);
  });
  drawArrows();
  if (opts.animate) {
    slide(opts.animate, flip);
    const san = branch ? viewed?.san : s.plies.at(-1)?.san;
    if (san) moveSound(kindOfSan(san), (SLIDE_MS / 1000) * 0.85); // as it lands
    if (s.gameOver && !branch) gameOverSound(s, SLIDE_MS / 1000 + 0.2);
  }

  renderPlayers(s, pieces, !!opts.preview || !!opts.thinking);
  renderReview(s, !!opts.preview || browsing);
  renderEval(s, branch ? branchEval() : browsing ? (viewed ? (viewed.eval ?? null) : s.startEval) : s.eval);
  renderOpening(s, !!opts.preview);
  renderCoach(s);
  speakNew(s);
  renderMoveList(s);
  renderBrowse(s);
  renderBranch(s);
  renderWaiting(s, !!opts.thinking);
  renderGameOver(s);
  renderHeld(s, !!opts.preview || !!opts.thinking);
  scheduleAutoContinue();
  renderSettings(s);
}

/** Slide the piece now standing on `to` from `from`'s position (FLIP-style). */
function slide({ from, to }: Sq, flip: boolean) {
  const sz = boardEl.clientWidth / 8;
  const [fc, fr] = displayPos(from, flip),
    [tc, tr] = displayPos(to, flip);
  const target = boardEl.querySelectorAll<HTMLElement>(".sq")[tr * 8 + tc];
  const piece = target?.querySelector<HTMLElement>(".piece");
  if (!piece) return;
  piece.style.zIndex = "4";
  piece.style.transform = `translate(${(fc - tc) * sz}px, ${(fr - tr) * sz}px)`;
  piece.getBoundingClientRect(); // force layout so the transition starts from here
  piece.style.transition = `transform ${SLIDE_MS}ms ease-out`;
  piece.style.transform = "";
}

function drawArrows() {
  if (!state) return;
  const flip = state.playerColor === "b";
  const sz = boardEl.clientWidth / 8;
  const center = (sq: string) => {
    const [c, r] = displayPos(sq, flip);
    return [c * sz + sz / 2, r * sz + sz / 2];
  };
  arrowsEl.setAttribute("viewBox", `0 0 ${sz * 8} ${sz * 8}`);
  arrowsEl.innerHTML = "";
  const arrows = isBrowsing() ? [] : [...state.arrows, ...(previewArrow ? [previewArrow] : [])];
  arrows.forEach((a, i) => {
    const color = a.color ?? "#3d9be9";
    const [x1, y1] = center(a.from),
      [x2, y2] = center(a.to);
    const len = Math.hypot(x2 - x1, y2 - y1),
      ux = (x2 - x1) / len,
      uy = (y2 - y1) / len;
    const ex = x2 - ux * sz * 0.3,
      ey = y2 - uy * sz * 0.3;
    arrowsEl.insertAdjacentHTML(
      "beforeend",
      `<defs><marker id="h${i}" markerWidth="4" markerHeight="4" refX="2" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="${color}"/></marker></defs>` +
        `<line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${color}" stroke-width="${sz * 0.16}" stroke-linecap="round" opacity=".8" marker-end="url(#h${i})"/>`,
    );
  });
}

const REVIEW_LABEL: Record<string, string> = {
  book: "Book move",
  best: "Best move",
  good: "Good move",
  inaccuracy: "Inaccuracy ?!",
  mistake: "Mistake ?",
  blunder: "Blunder ??",
};

const QUALITY_HELP: Record<string, string> = {
  book: "A well-known opening move, played by strong players for years.",
  best: "The engine's top choice, or as good as it.",
  good: "A sound move that keeps your position about the same.",
  inaccuracy: "Not a disaster, but a better move was available.",
  mistake: "This gave away a real part of your advantage.",
  blunder: "A serious error that could cost the game, often losing a piece or allowing mate.",
};

/** "about 1.4 pawns" from centipawns. */
const pawns = (cp: number) => (cp >= 50 ? `about ${(cp / 100).toFixed(1)} pawns` : "a little");

function renderReview(s: GameSnapshot, pending: boolean) {
  const el = $("review");
  if (pending || !s.review) {
    el.className = "pill hidden";
    return;
  }
  const r = s.review;
  el.className = `pill q-${r.classification}`;
  el.textContent = `${r.san} · ${REVIEW_LABEL[r.classification]}`;
  let tip = `<span class="t-head">${esc(REVIEW_LABEL[r.classification])}</span>${QUALITY_HELP[r.classification]}`;
  if (r.classification !== "book" && r.classification !== "best" && r.bestSan && r.bestSan !== r.san) {
    tip += `<br><br>Best was <b>${esc(r.bestSan)}</b>${r.cpLoss >= 20 ? `; your move lost ${pawns(r.cpLoss)} of value` : ""}.`;
  }
  if (r.evalBefore && r.evalAfter)
    tip += `<br><span class="t-muted">Evaluation ${esc(r.evalBefore)} → ${esc(r.evalAfter)}</span>`;
  el.dataset.tip = tip;
}

let mateChecked = { fen: "", mate: false };

/** Is there a checkmate to find right now? Said at once, as the coach's comment can come too late. */
function mateNow(s: GameSnapshot): boolean {
  if (s.turn !== s.playerColor || s.settings.coachMode === "ask" || s.settings.thinkFirst) return false;
  if (mateChecked.fen !== s.fen) mateChecked = { fen: s.fen, mate: hasMateInOne(s.fen) };
  return mateChecked.mate;
}

/** Status pill, opponent "thinking" pill, player names, captured pieces and material balance. */
function renderPlayers(s: GameSnapshot, pieces: Pieces, thinking: boolean) {
  const you = s.playerColor,
    them = you === "w" ? "b" : "w";
  $("avatar-top").innerHTML = pieceSvg(them, "k");
  $("avatar-bottom").innerHTML = pieceSvg(you, "k");
  $("you-color").textContent = you === "w" ? "Playing White" : "Playing Black";
  const lvl = LEVELS.find((l) => l.level === s.settings.level);
  $("engine-level").textContent = lvl ? `Level ${lvl.level} · ${lvl.label}` : "";
  $("pill-top").classList.toggle("hidden", !thinking);

  const status = $("status");
  const check = /check/i.test(s.status) && !s.gameOver;
  status.className = `pill${s.gameOver ? " over" : check ? " check" : s.turn === you && !thinking ? " turn" : ""}`;
  status.innerHTML = s.gameOver
    ? esc(s.status.replace(/\.$/, ""))
    : thinking
      ? "Opponent's move"
      : s.waiting
        ? "Opponent waiting"
        : `<span class="dot"></span>${mateNow(s) ? "Mate in one!" : `${s.turn === you ? "Your move" : "Opponent's move"}${check ? " · check!" : ""}`}`;
  status.dataset.tip = mateNow(s) ? "One of your moves is checkmate. Look at every check." : esc(s.status);

  // Captured pieces: what's missing from each side compared with a full set.
  const FULL: Record<string, number> = { q: 1, r: 2, b: 2, n: 2, p: 8 };
  const missing = (color: "w" | "b") => {
    const count: Record<string, number> = { q: 0, r: 0, b: 0, n: 0, p: 0 };
    for (const p of pieces.values()) if (p.color === color && p.type in count) count[p.type]++;
    return Object.keys(FULL).flatMap((t) => Array(Math.max(0, FULL[t] - count[t])).fill(t) as string[]);
  };
  const material = (color: "w" | "b") =>
    [...pieces.values()].filter((p) => p.color === color).reduce((n, p) => n + VALUE[p.type], 0);
  const diff = material(you) - material(them);
  const capHtml = (takenColor: "w" | "b", adv: number) => {
    const taken = missing(takenColor);
    let html = "",
      prev = "";
    for (const t of taken.reverse()) {
      if (prev && t !== prev) html += `<span class="gap"></span>`;
      html += `<span class="cap">${pieceSvg(takenColor, t)}</span>`;
      prev = t;
    }
    if (adv > 0) html += `<span class="adv">+${adv}</span>`;
    return html;
  };
  const capTip = (who: string, adv: number) =>
    `Pieces ${who} captured.<br><span class="t-muted">Values: pawn 1, knight 3, bishop 3, rook 5, queen 9.</span>` +
    (adv > 0
      ? `<br>${who === "you" ? "You are" : "Your opponent is"} <b>${adv}</b> point${adv === 1 ? "" : "s"} ahead in material.`
      : "");
  const top = $("cap-top"),
    bottom = $("cap-bottom");
  top.innerHTML = capHtml(you, -diff);
  bottom.innerHTML = capHtml(them, diff);
  top.dataset.tip = capTip("your opponent has", -diff);
  bottom.dataset.tip = capTip("you", diff);
  if (!top.innerHTML) delete top.dataset.tip;
  if (!bottom.innerHTML) delete bottom.dataset.tip;
}

function renderEval(s: GameSnapshot, evalText: string | null) {
  const bar = $("evalbar");
  bar.classList.toggle("hidden", !s.settings.showEval);
  bar.classList.toggle("flip", s.playerColor === "b");
  bar.style.height = `${boardEl.clientHeight}px`;
  if (!s.settings.showEval) return;
  const e = evalText ?? "?";
  let pct: number;
  if (e === "1-0") pct = 100;
  else if (e === "0-1") pct = 0;
  else if (e === "½-½") pct = 50;
  else if (e === "?") pct = 50;
  else if (e.includes("M")) pct = e.startsWith("-") ? 0 : 100;
  else pct = 50 + 50 * (2 / (1 + Math.exp(-0.368208 * Number(e))) - 1); // pawns -> White's win chance
  bar.querySelector<HTMLElement>(".fill")!.style.height = `${pct}%`;
  // The number sits at the leading side's end of the bar, on that side's colour.
  bar.classList.toggle("black-ahead", pct < 50);
  bar.querySelector<HTMLElement>(".label")!.textContent = e;
  bar.dataset.tip = evalTip(e, s.playerColor);
}

/** The evaluation in plain words, from the student's side. */
function evalTip(e: string, you: "w" | "b"): string {
  const head = `<span class="t-head">Evaluation: ${esc(e)}</span>`;
  const foot = `<br><span class="t-muted">Measured in pawns from White's side: + is good for White, − for Black.</span>`;
  if (e === "?") return `${head}Not worked out yet.`;
  if (/^[01½]/.test(e) && e.includes("-")) return `${head}The game is over.`;
  const mate = e.match(/^(-?)M(\d+)/);
  if (mate) {
    const whiteMates = mate[1] !== "-";
    const yours = whiteMates === (you === "w");
    return `${head}${yours ? "You have" : "Your opponent has"} a forced checkmate in ${mate[2]}.${foot}`;
  }
  const v = Number(e),
    forYou = you === "w" ? v : -v,
    size = Math.abs(v);
  const who = forYou > 0 ? "You are" : "Your opponent is";
  const words =
    size < 0.3
      ? "The position is about equal."
      : size < 1
        ? `${who} slightly better.`
        : size < 2.5
          ? `${who} clearly better, worth about ${size.toFixed(1)} pawns.`
          : size < 5
            ? `${who} much better, as if a piece up.`
            : `${who} winning.`;
  return `${head}${words}${foot}`;
}

function renderOpening(s: GameSnapshot, pending: boolean) {
  const el = $("opening");
  const o = s.opening;
  $("opening-card").classList.toggle("hidden", !o);
  if (!o) {
    el.innerHTML = "";
    return;
  }
  const badge = o.inBook
    ? `<span class="badge book" data-tip="You're still following moves from the opening book: well-tested moves played by strong players.">In book</span>`
    : `<span class="badge out" data-tip="${esc(`The game has left the known opening lines${o.leftBook ? ` (with ${o.leftBook})` : ""}. From here you're on your own: use the opening principles of centre, development and king safety.`)}">Out of book${o.leftBook ? ` since ${esc(o.leftBook)}` : ""}</span>`;
  const ecoTip = esc(
    `ECO code ${o.eco}: the standard catalogue number for this opening (Encyclopaedia of Chess Openings). A = flank openings, B = 1.e4 except 1...e5 and the French, C = 1.e4 e5 and the French, D = 1.d4 d5, E = Indian defences.`,
  );
  let html = `<div class="oname-row"><span class="oname">${esc(o.name)}</span><span class="eco" data-tip="${ecoTip}">${esc(o.eco)}</span>${badge}</div>`;
  if (s.settings.showBook) {
    if (o.inBook) {
      // The moves played so far, then the book's main line ahead in muted italics.
      const line = [...s.history, ...o.mainLine];
      const played = s.history.length;
      html += `<div class="line" data-tip="The moves so far, then the book's main line (in grey): what strong players most often play next.">${movesHtml(line, (i) => (i >= played ? "future" : ""))}${o.mainLine.length ? "" : ' <span class="sep">·</span><span class="future">end of book</span>'}</div>`;
      if (o.continuations.length && s.turn === s.playerColor && !s.gameOver && !pending) {
        html += `<div class="chips">${o.continuations
          .map((c, i) => {
            const variation = c.name ? c.name.split(": ").slice(1).join(": ") || c.name : "";
            const tip = `${c.name ? `<span class="t-head">${esc(c.name)}</span>` : ""}A book move${i === 0 ? ", and the most popular here" : ""}. The arrow shows it on the board.<br><span class="t-muted">Click to play it.</span>`;
            return `<span class="chip" data-i="${i}" data-tip="${esc(tip)}"><b>${esc(c.san)}</b>${variation ? ` <span>${esc(variation)}</span>` : ""}</span>`;
          })
          .join("")}</div>`;
      }
    } else if (o.namedLine.length) {
      html += `<div class="line">${movesHtml(o.namedLine)}</div>`;
    }
  }
  el.innerHTML = html;
  el.querySelectorAll<HTMLElement>(".chip").forEach((chip) => {
    const c = o.continuations[Number(chip.dataset.i)];
    chip.onmouseenter = () => {
      previewArrow = { from: c.from, to: c.to, color: "#5fae6a" };
      drawArrows();
    };
    chip.onmouseleave = () => {
      previewArrow = null;
      drawArrows();
    };
    chip.onclick = () => {
      previewArrow = null;
      void playMove({ from: c.from, to: c.to });
    };
  });
}

const QUALITY_GLYPH: Record<string, string> = { inaccuracy: "?!", mistake: "?", blunder: "??" };

/** Clickable move list with quality marks; the browsed (or latest) move is highlighted. */
function renderMoveList(s: GameSnapshot) {
  const current = viewPly ?? s.plies.length;
  const el = $("moves");
  if (!s.plies.length) {
    el.innerHTML = `<div class="empty">No moves yet.</div>`;
    return;
  }
  // Two columns, White then Black; a game from a position with Black to move starts with "…".
  const blackFirst = s.startFen.split(" ")[1] === "b";
  const firstMoveNo = Number(s.startFen.split(" ")[5]) || 1;
  const cells: string[] = [];
  const slots: (number | null)[] = [...(blackFirst ? [null] : []), ...s.plies.map((_, i) => i)];
  for (let k = 0; k < slots.length; k += 2) {
    const row = k / 2,
      alt = row % 2 === 1 ? " row-alt" : "";
    cells.push(`<span class="num${alt}">${firstMoveNo + row}.</span>`);
    for (const i of [slots[k], slots[k + 1]]) {
      if (i === null || i === undefined) {
        cells.push(`<span class="ply${alt}" style="cursor:default">${i === null ? "…" : ""}</span>`);
        continue;
      }
      const p = s.plies[i];
      const glyph =
        p.quality && QUALITY_GLYPH[p.quality]
          ? `<span class="glyph g-${p.quality}">${QUALITY_GLYPH[p.quality]}</span>`
          : "";
      let tip = "";
      if (p.quality) {
        tip = `<span class="t-head">${esc(REVIEW_LABEL[p.quality])}</span>${QUALITY_HELP[p.quality]}`;
        if (p.lossCp && p.lossCp >= 20 && p.quality !== "book")
          tip += `<br>Lost ${pawns(p.lossCp)} compared with the best move.`;
        tip += "<br>";
      }
      tip += `<span class="t-muted">Click to look at the position after ${esc(p.san)}.</span>`;
      cells.push(
        `<span class="ply${alt}${i + 1 === current ? " current" : ""}" data-ply="${i + 1}" data-tip="${esc(tip)}">${esc(p.san)}${glyph}</span>`,
      );
    }
  }
  el.innerHTML = cells.join("");
  for (const m of el.querySelectorAll<HTMLElement>(".ply")) m.onclick = () => browseTo(Number(m.dataset.ply));
  el.querySelector(".current")?.scrollIntoView({ block: "nearest" });
}

function renderBrowse(s: GameSnapshot) {
  const browsing = isBrowsing() && !branch;
  $("viewing").classList.toggle("hidden", !browsing);
  if (browsing) {
    const p = viewPly!;
    const label =
      p === 0 ? "the start position" : `after ${Math.ceil(p / 2)}${p % 2 === 1 ? "." : "..."}${s.plies[p - 1].san}`;
    $("viewing-text").textContent = `Viewing ${label}`;
  }
  const at = position();
  const atEnd = branch ? at === branch.plies.length : !browsing;
  $<HTMLButtonElement>("nav-start").disabled = at === 0;
  $<HTMLButtonElement>("nav-prev").disabled = at === 0;
  $<HTMLButtonElement>("nav-next").disabled = atEnd;
  $<HTMLButtonElement>("nav-end").disabled = atEnd;
}

/** Half-moves shown: of the branch if there is one, otherwise of the game. */
const position = () => branch?.at ?? viewPly ?? state?.plies.length ?? 0;

/** The navigation buttons and arrow keys: through the branch if there is one, otherwise the game. */
function goTo(ply: number) {
  if (!branch) return browseTo(ply);
  pauseLine();
  showBranchAt(ply);
}

// ---- lines and exploring ---------------------------------------------------------
// Everything here happens on the board only: the server's game doesn't change.

function closeBranch() {
  clearTimeout(playTimer);
  playTimer = undefined;
  branch = null;
  exploreNote = "";
  selected = null;
}

function pauseLine() {
  clearTimeout(playTimer);
  playTimer = undefined;
}

function showBranchAt(at: number) {
  if (!branch) return;
  const from = branch.at;
  branch.at = Math.max(0, Math.min(at, branch.plies.length));
  selected = null;
  render({ animate: branch.at === from + 1 ? branch.plies[from] : null });
}

/** Play the branch forward one move at a time until it ends or the student takes over. */
function playLine() {
  clearTimeout(playTimer);
  playTimer = setTimeout(() => {
    if (!branch) return;
    const last = branch.at + 1 >= branch.plies.length;
    if (last) playTimer = undefined;
    showBranchAt(branch.at + 1);
    if (!last) playLine();
  }, LINE_STEP_MS);
}

/** Show a line from the coach (or the engine) and start playing it. */
function openLine(line: ShownLine, opts: { ply?: number | null; exploring?: boolean } = {}) {
  if (!state || busy || exploreBusy) return;
  closeBranch();
  viewPly = null;
  // Where in the game the line starts, if it's a position from the game (for questions about it).
  const known = [state.startFen, ...state.plies.map((p) => p.fen)].lastIndexOf(line.startFen);
  branch = {
    title: line.title,
    startFen: line.startFen,
    ply: opts.ply ?? (known >= 0 ? known : null),
    plies: line.plies,
    at: 0,
    result: line.result,
    exploring: opts.exploring ?? false,
    gameFen: state.fen,
  };
  playLine(); // before rendering, so the button says Pause
  render();
}

/** Start exploring from the position on the board, or the student's last choice before it. */
function startExploring() {
  if (!state || busy || branch) return;
  const turnAt = (ply: number) => (ply === 0 ? state!.startFen : state!.plies[ply - 1].fen).split(" ")[1];
  let ply = viewPly ?? state.plies.length;
  if (turnAt(ply) !== state.playerColor || (viewPly === null && new Chess(state.fen).isGameOver())) ply--;
  while (ply > 0 && turnAt(ply) !== state.playerColor) ply--;
  if (ply < 0 || turnAt(ply) !== state.playerColor) return;
  viewPly = null;
  selected = null;
  branch = {
    title: "What if?",
    startFen: ply === 0 ? state.startFen : state.plies[ply - 1].fen,
    ply,
    plies: [],
    at: 0,
    result: null,
    exploring: true,
    gameFen: state.fen,
  };
  render();
}

const branchFen = (b: Branch) => (b.at > 0 ? b.plies[b.at - 1].fen : b.startFen);

/** Where each piece can go in the position on the board: either side's pieces while exploring. */
function legalTargets(): Record<string, string[]> {
  if (!branch) return state && !isBrowsing() ? state.legalMoves : {};
  const out: Record<string, string[]> = {};
  for (const m of new Chess(branchFen(branch)).moves({ verbose: true })) {
    out[m.from] ??= [];
    out[m.from].push(m.to);
  }
  return out;
}

/** The engine's view of the branch position, if a move tried there told us. */
function branchEval(): string | null {
  if (!branch) return null;
  const fen = branchFen(branch);
  for (const list of tried.values()) for (const t of list) if (t.plies.some((p) => p.fen === fen)) return t.eval;
  return state?.plies.find((p) => p.fen === fen)?.eval ?? null;
}

/**
 * Try a move in the branch. After one of the student's own, the opponent gives its best answer.
 * Without a move, the engine plays its choice for the student.
 */
async function exploreMove(move?: Sq) {
  const b = branch;
  if (!b || exploreBusy) return;
  pauseLine();
  const fen = branchFen(b);
  const mine = fen.split(" ")[1] === state?.playerColor;
  if (!move && !mine) return;
  b.exploring = true; // moving a piece while watching a line takes it over
  b.title = "What if?";
  b.result = null;
  b.plies = b.plies.slice(0, b.at);
  selected = null;
  exploreNote = "";
  if (move) {
    const m = new Chess(fen).move({ ...move, promotion: "q" });
    b.plies.push({ san: m.san, from: m.from, to: m.to, fen: m.after });
    b.at++;
  }
  exploreBusy = mine;
  render({ animate: move ? b.plies[b.at - 1] : null });
  if (!mine) return; // trying a different reply for the opponent: now it's the student's turn
  const stillHere = () => branch === b;
  const show = async (upTo: Explored) => {
    for (const p of upTo.plies.slice(move ? 1 : 0)) {
      await sleep(move ? 350 : 500);
      if (!stillHere()) return;
      b.plies.push(p);
      b.at = b.plies.length;
      render({ animate: p });
    }
  };
  try {
    const r = await backend.explore(fen, move);
    const list = tried.get(fen) ?? [];
    if (!list.some((t) => t.plies[0].san === r.plies[0].san)) list.push(r);
    tried.set(fen, list);
    if (!stillHere()) return;
    exploreNote = `${r.plies[0].san}: ${REVIEW_LABEL[r.quality]}. ${r.verdict}.`;
    await show(r);
  } catch (e) {
    exploreNote = (e as Error).message;
  } finally {
    exploreBusy = false;
    if (stillHere()) render();
  }
}

/** Reveal the best move a step at a time: what to look for, which piece, then the move itself. */
async function nextClue() {
  const b = branch;
  if (!b || exploreBusy) return;
  const fen = branchFen(b);
  const step = (clues.get(fen)?.step ?? 0) + 1;
  if (step > 2) return exploreMove();
  exploreBusy = true;
  render();
  try {
    const c = await backend.clue(fen, step as 1 | 2);
    clues.set(fen, { step: step as 1 | 2, ...c });
    if (branch === b) exploreNote = "";
  } catch (e) {
    if (branch === b) exploreNote = (e as Error).message;
  } finally {
    exploreBusy = false;
    if (branch === b) render();
  }
}

/** "12.Nf3" for ply `i` of the branch. */
function branchLabel(b: Branch, i: number): string {
  const [, turn, , , , no] = b.startFen.split(" ");
  const n = i + (turn === "b" ? 1 : 0);
  return `${Number(no) + Math.floor(n / 2)}${n % 2 === 0 ? "." : "..."}${b.plies[i].san}`;
}

/** What the reveal button offers next, by how many clues have been given. */
const CLUE_BUTTON = [
  ["Give me a clue", "What to look for here, without naming the piece or the move."],
  ["Which piece?", "A bigger clue: shows which piece to move, but not where."],
  ["Reveal best", "Gives the answer away: plays the engine's choice for you here."],
];

function renderBranch(s: GameSnapshot) {
  const b = branch;
  $("exploring").classList.toggle("hidden", !b);
  $("options-card").classList.toggle("hidden", !b?.exploring);
  $("side").classList.toggle("exploring", !!b?.exploring);
  $<HTMLButtonElement>("what-if").disabled = b !== null || (s.plies.length === 0 && s.playerColor === "b");
  if (!b) return;
  const atEnd = b.at === b.plies.length;
  const mine = branchFen(b).split(" ")[1] === s.playerColor;
  const over = new Chess(branchFen(b)).isGameOver();
  const where = b.at > 0 ? branchLabel(b, b.at - 1) : "";
  const clue = clues.get(branchFen(b));
  $("exploring-text").textContent = b.exploring
    ? exploreBusy
      ? "Finding the best answer…"
      : `${exploreNote || (clue && `Clue: ${clue.text.replace(/[^?]$/, "$&.")}`) || "Try any move: the real game won't change."}${where ? ` (after ${where})` : ""}`
    : `${b.title} · ${b.at} of ${b.plies.length}${where ? `: ${where}` : ""}${atEnd && b.result ? `. ${b.result}.` : ""}`;
  const play = $("line-play");
  play.classList.toggle("hidden", b.exploring);
  play.textContent = playTimer !== undefined ? "⏸ Pause" : atEnd ? "↻ Replay" : "▶ Play";
  $("explore-again").classList.toggle("hidden", !b.exploring || b.at === 0);
  $("explore-best").classList.toggle("hidden", !b.exploring || !mine || over);
  $<HTMLButtonElement>("explore-again").disabled = exploreBusy;
  $<HTMLButtonElement>("explore-best").disabled = exploreBusy;
  const [label, tip] = CLUE_BUTTON[clue?.step ?? 0];
  $("explore-best").textContent = label;
  $("explore-best").dataset.tip = tip;

  // Side by side: every move tried from where the exploring began.
  const list = tried.get(b.startFen) ?? [];
  const el = $("options");
  el.innerHTML = list.length
    ? ""
    : `<div class="empty">Try a move, then go back and try another: each one is listed here so you can compare them.</div>`;
  for (const t of list) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `option${b.plies[0]?.san === t.plies[0].san ? " active" : ""}`;
    row.dataset.tip = "Watch how this is likely to go.";
    row.innerHTML = `<b>${esc(t.plies[0].san)}</b><span class="pill q-${t.quality}">${esc(REVIEW_LABEL[t.quality])}</span><span class="t-muted">${esc([t.verdict, t.line.result].filter(Boolean).join(". "))}. ${esc(t.eval)}</span>`;
    row.onclick = () => {
      // Keep the table open while the line plays.
      openLine(t.line, { ply: b.ply, exploring: true });
      exploreNote = `${t.plies[0].san}: ${REVIEW_LABEL[t.quality]}. ${t.verdict}.`;
      render();
    };
    el.appendChild(row);
  }
  // Scroll the list itself, never the page, to the move being looked at.
  const active = el.querySelector<HTMLElement>(".active") ?? (el.lastElementChild as HTMLElement);
  el.scrollTop += active.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
}

function browseTo(ply: number) {
  if (!state || busy) return;
  closeBranch();
  viewPly = ply >= state.plies.length ? null : Math.max(0, ply);
  selected = null;
  render();
}

// ---- reading coach messages aloud -------------------------------------------------
// Messages are spoken sentence by sentence: the first sentence starts as soon as it's
// synthesised, and the next one is fetched while the current one plays.
type Part = { id: number; part: number };
/** Highest coach message id already spoken (or skipped); null until the first state arrives. */
let heardId: number | null = null;
const speechQueue: Part[] = [];
let currentAudio: HTMLAudioElement | null = null;
let speakingId: number | null = null;
/** The next part, already loading. */
let preloaded: { key: string; audio: Promise<HTMLAudioElement> } | null = null;

const partKey = (p: Part) => `${p.id}:${p.part}`;

function loadPart(p: Part): Promise<HTMLAudioElement> {
  const voiceKey = state ? `${state.settings.voice}@${state.settings.speed}` : "";
  return backend.speechUrl(p.id, p.part, voiceKey).then((url) => {
    const a = new Audio(url);
    a.preload = "auto"; // start fetching now (the server waits for synthesis)
    a.load();
    return a;
  });
}

function stopSpeech() {
  speechQueue.length = 0;
  preloaded = null;
  currentAudio?.pause();
  currentAudio = null;
  speakingId = null;
  if (state) renderCoach(state);
}

/** True while a message is being read aloud, or loading to be read. */
const isSpeaking = () => currentAudio !== null || speechQueue.length > 0 || speakingId !== null;

/** Stop reading aloud; in step-by-step mode, let the opponent reply straight away rather than wait. */
function skipSpeech() {
  stopSpeech();
  if (state?.waiting?.reason === "step" && coachReplied(state, state.waiting.afterCoachId) && !isBrowsing()) {
    void continueGame();
  }
}

async function playNext() {
  if (currentAudio || !speechQueue.length) return;
  const next = speechQueue.shift()!;
  const audioP = preloaded?.key === partKey(next) ? preloaded.audio : loadPart(next);
  preloaded = null;
  // Reserve the player so a second call doesn't start in parallel while this one loads.
  const placeholder = new Audio();
  currentAudio = placeholder;
  try {
    const audio = await audioP;
    if (currentAudio !== placeholder) return; // stopped meanwhile
    currentAudio = audio;
    speakingId = next.id;
    if (state) renderCoach(state);
    if (speechQueue[0]) preloaded = { key: partKey(speechQueue[0]), audio: loadPart(speechQueue[0]) };
    const done = () => {
      if (currentAudio !== audio) return;
      currentAudio = null;
      // Between sentences of the same message, stay "speaking" rather than flicker off and on.
      if (speechQueue[0]?.id !== speakingId) {
        speakingId = null;
        if (state) renderCoach(state);
      }
      void playNext();
      scheduleAutoContinue();
    };
    audio.onended = done;
    audio.onerror = done;
    await audio.play();
  } catch (e) {
    // Most likely the browser's autoplay rule (no click on the page yet): skip quietly.
    if (currentAudio === placeholder || currentAudio?.paused) {
      currentAudio = null;
      speakingId = null;
    }
    console.warn("speech:", e);
    void playNext();
    scheduleAutoContinue();
  }
}

function queueMessage(id: number, parts: number) {
  for (let part = 0; part < parts; part++) speechQueue.push({ id, part });
}

/** Queue any new coach messages for reading, if reading aloud is on. */
function speakNew(s: GameSnapshot) {
  const latest = s.coach.at(-1)?.id ?? 0;
  if (heardId === null || latest < heardId) {
    heardId = latest;
    return;
  } // first load or new game: don't read old messages
  if (s.settings.speak) {
    // Only read comments about the position on the board: if the game has moved on since a
    // comment was written (you moved while the coach was thinking), show it but don't read it.
    for (const m of s.coach) if (m.id > heardId && m.ply >= s.plies.length) queueMessage(m.id, m.parts);
    void playNext();
  }
  heardId = latest;
}

/** Read a message again; `firstOnly` plays just its first sentence (a preview after changing the voice or speed). */
function replay(id: number, { firstOnly = false } = {}) {
  const m = state?.coach.find((c) => c.id === id);
  if (!m) return;
  stopSpeech();
  queueMessage(id, firstOnly ? Math.min(1, m.parts) : m.parts);
  void playNext();
}

/** Rendered coach messages by id. Updated in place, so speech starting and stopping doesn't
 * rebuild the panel (which replayed the fade-in and made the scroll bar flash). */
const coachEls = new Map<number, HTMLElement>();
/** The same for the student's own questions. */
const questionEls = new Map<number, HTMLElement>();

function renderCoach(s: GameSnapshot) {
  const coach = $("coach");
  $("plan").classList.toggle("hidden", !s.plan);
  $("plan-label").textContent = s.planIsOwn ? "Your plan" : "Suggested plan";
  $("plan-text").textContent = s.plan ?? "";
  const ids = new Set(s.coach.map((m) => m.id));
  for (const [id, el] of coachEls) {
    if (!ids.has(id)) {
      el.remove();
      coachEls.delete(id);
    }
  }
  const asked = new Set(s.questions.map((q) => q.id));
  for (const [id, el] of questionEls) {
    if (!asked.has(id)) {
      el.remove();
      questionEls.delete(id);
    }
  }
  const empty = coach.querySelector(".empty");
  if (s.coach.length || s.questions.length) empty?.remove();
  else if (!empty) {
    coach.innerHTML = `<div class="empty">Make a move and your coach will comment here. Hover over pieces, moves and buttons for explanations.</div>`;
  }
  let added = false;
  /** Add the questions asked before coach message `id`. */
  const addQuestions = (id: number) => {
    for (const q of s.questions) {
      if (q.afterCoachId >= id || questionEls.has(q.id)) continue;
      const d = document.createElement("div");
      d.className = "msg mine";
      d.textContent = q.text;
      coach.appendChild(d);
      questionEls.set(q.id, d);
      added = true;
    }
  };
  for (const m of s.coach) {
    addQuestions(m.id);
    let d = coachEls.get(m.id);
    if (!d) {
      d = document.createElement("div");
      d.textContent = m.text;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "replay";
      b.textContent = "▶";
      b.onclick = () => replay(m.id);
      d.appendChild(b);
      for (const line of m.lines) {
        const show = document.createElement("button");
        show.type = "button";
        show.className = "line-btn";
        show.textContent = `▶ ${line.title}`;
        show.dataset.tip = "Watch this on the board. The real game doesn't change.";
        show.onclick = () => openLine(line);
        d.appendChild(show);
      }
      coach.appendChild(d);
      coachEls.set(m.id, d);
      added = true;
    }
    d.className = `msg${m.id === speakingId ? " speaking" : ""}${m === s.coach.at(-1) ? " latest" : ""}`;
    const b = d.querySelector<HTMLElement>(".replay");
    if (b) b.dataset.tip = m.id === speakingId ? "Playing… click to start again" : "Read this message aloud";
  }
  addQuestions(Infinity);
  const sp = s.speech;
  const st = $("speech-status");
  st.textContent = !s.settings.speak
    ? "Muted"
    : speakingId !== null
      ? "Speaking…"
      : sp.status === "loading"
        ? "Loading voice…"
        : sp.status === "error"
          ? "Voice unavailable"
          : "Your chess coach";
  if (sp.error) st.dataset.tip = esc(sp.error);
  else delete st.dataset.tip;
  $("skip-speech").classList.toggle("hidden", !isSpeaking());
  const toggle = $("speak-toggle");
  toggle.textContent = s.settings.speak ? "🔊" : "🔇";
  toggle.classList.toggle("off", !s.settings.speak);
  toggle.dataset.tip = s.settings.speak ? "Mute the coach's voice" : "Read the coach's messages aloud";
  if (added) coach.scrollTop = coach.scrollHeight; // only jump when there's something new to see
  if (awaitingCoach !== null && coachReplied(s, awaitingCoach)) awaitingCoach = null;
  setThinking(awaitingCoach !== null ? "Coach is thinking" : "");
}

function setThinking(text: string, dots = true) {
  const el = $("thinking");
  el.innerHTML = text ? `${dots ? `<span class="dots"><i></i><i></i><i></i></span>` : ""}${esc(text)}` : "";
}

function renderSettings(s: GameSnapshot) {
  const level = $<HTMLSelectElement>("level");
  if (!level.options.length) {
    for (const l of LEVELS) level.add(new Option(`${l.level}. ${l.label}`, String(l.level)));
  }
  level.value = String(s.settings.level);
  $<HTMLSelectElement>("coach-mode").value = s.settings.coachMode;
  $<HTMLInputElement>("think-first").checked = s.settings.thinkFirst;
  $<HTMLInputElement>("show-book").checked = s.settings.showBook;
  $<HTMLInputElement>("show-eval").checked = s.settings.showEval;
  $<HTMLSelectElement>("voice").value = s.settings.voice;
  const speed = $<HTMLInputElement>("speed");
  if (document.activeElement !== speed) speed.value = String(s.settings.speed ?? 1.2);
  $("speed-out").textContent = `${Number(speed.value).toFixed(1)}×`;
  $<HTMLInputElement>("show-hints").checked = showHints;
  $("mode").textContent = `${backend.name} · engine: ${s.engine}`;
}

// ---- actions ---------------------------------------------------------------------

async function act(fn: () => Promise<GameSnapshot>, opts: { quiet?: boolean } = {}) {
  if (busy) return;
  if (opts.quiet) stopSpeech();
  busy = true;
  const before = state;
  try {
    state = await fn();
  } catch (e) {
    $("status").textContent = (e as Error).message;
    return;
  } finally {
    busy = false;
  }
  // e.g. a new game as Black: the engine has already made the first move
  const engineOpened = state.history.length === 1 && state.playerColor === "b" && before?.version !== state.version;
  render({ animate: engineOpened ? state.lastMove : null });
}

/** Start again: with the same colour, or the other one. */
function newGame(color: "w" | "b") {
  awaitingCoach = null;
  viewPly = null;
  clues.clear();
  void act(() => backend.newGame(color), { quiet: true });
}

function renderGameOver(s: GameSnapshot) {
  $("over").classList.toggle("hidden", !s.gameOver || isBrowsing());
  $<HTMLButtonElement>("end-game").disabled = s.gameOver || s.plies.length === 0;
  $<HTMLButtonElement>("offer-draw").disabled = s.turn !== s.playerColor;
  if (!s.gameOver) return;
  const won = s.result === (s.playerColor === "w" ? "1-0" : "0-1");
  $("over-text").textContent = won ? `You won! ${s.status}` : s.status;
  $("play-other").textContent = `Play as ${s.playerColor === "w" ? "Black" : "White"}`;
}

/** Offer a draw or resign, and say so if the draw was declined. */
async function endGame(how: "draw" | "resign") {
  if (!state || busy) return;
  closeBranch();
  viewPly = null;
  const after = lastCoachId(state);
  await act(() => backend.end(how), { quiet: true });
  if (state.gameOver) {
    gameOverSound(state, 0.1);
    if (state.settings.coachMode !== "ask") {
      waitForCoach(after);
      render();
    }
  } else if (how === "draw") setThinking("Your opponent turns down the draw and plays on.", false);
}

let takingBack = false;

/**
 * Take back the last turn. A click while the opponent is thinking counts too: it waits for the
 * reply, then takes both moves back. More clicks before that's done don't undo any further.
 */
async function takeBack() {
  if (takingBack || !state) return;
  takingBack = true;
  const button = $<HTMLButtonElement>("takeback");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "↶ Taking back…";
  try {
    while (busy) await sleep(50);
    awaitingCoach = null;
    viewPly = null;
    await act(() => backend.takeback(), { quiet: true });
  } finally {
    takingBack = false;
    button.disabled = false;
    button.textContent = label;
  }
}

/** A move that would be stalemate, not played until the student says they mean it. */
let held: { fen: string; move: Sq } | null = null;

function renderHeld(s: GameSnapshot, thinking: boolean) {
  const show = held !== null && held.fen === s.fen && !s.gameOver && !isBrowsing() && !thinking;
  $("held").classList.toggle("hidden", !show);
  if (show)
    $("held-text").textContent =
      `Stalemate! ${s.playerColor === "w" ? "Black" : "White"} would have no legal move: a draw.`;
}

/** Player move: show it at once, pause as if the opponent were thinking, then slide in the reply. */
async function playMove(move: Sq, { sure = false } = {}) {
  if (busy || !state) return;
  held = null;
  if (!sure && wastesWin(state.fen, move, state.eval)) {
    held = { fen: state.fen, move };
    selected = null;
    render();
    return;
  }
  busy = true;
  selected = null;
  viewPly = null;
  closeBranch();
  stopSpeech(); // the commentary was about the position before this move
  const before = state;
  const started = Date.now();
  if (before.settings.coachMode === "turn" || before.settings.coachMode === "step") {
    waitForCoach(lastCoachId(before));
  }
  const moving = parseFen(before.fen);
  const piece = moving.get(move.from);
  moveSound({
    capture: moving.has(move.to) || (piece?.type === "p" && move.from[0] !== move.to[0]),
    castle: piece?.type === "k" && Math.abs(FILES.indexOf(move.to[0]) - FILES.indexOf(move.from[0])) === 2,
  });
  render({ preview: move });
  try {
    const next = await backend.move(move.from, move.to);
    const engineReplied = next.history.length > before.history.length + 1;
    // Only now do we know whether the player's move gave check or ended the game.
    const mySan = next.plies[before.plies.length]?.san ?? "";
    if (mySan.includes("+")) chime(0, [988], { volume: 0.09, decay: 0.45 });
    if (!engineReplied && next.gameOver) gameOverSound(next, 0.1);
    if (engineReplied) {
      const [lo, hi] = ENGINE_THINK_MS;
      await sleep(lo + Math.random() * (hi - lo) - (Date.now() - started));
    }
    state = next;
    if (next.waiting && awaitingCoach === null) waitForCoach(next.waiting.afterCoachId); // e.g. a mistake in "mistakes" mode
    render({ animate: engineReplied ? next.lastMove : null });
  } catch (e) {
    awaitingCoach = null;
    render();
    $("status").textContent = (e as Error).message;
  } finally {
    busy = false;
  }
}

// ---- the opponent waiting for the coach ----------------------------------------------

function renderWaiting(s: GameSnapshot, thinking: boolean) {
  const w = s.waiting;
  const show = !!w && !isBrowsing() && !thinking;
  const el = $("waiting");
  el.classList.toggle("hidden", !show);
  if (!show || !w) return;
  $("wait-allows").classList.toggle("hidden", !w.allows);
  $("wait-better").classList.toggle("hidden", !w.better);
  el.classList.toggle("mistake", w.reason === "mistake");
  const arrived = coachReplied(s, w.afterCoachId);
  $("waiting-text").textContent =
    w.reason === "mistake"
      ? arrived
        ? "That move has a problem. Take it back and look for a better one, or continue."
        : "Hold on: that move has a problem. Your coach is taking a look…"
      : arrived
        ? "Your opponent will reply once the coach has finished."
        : "Your opponent is waiting for the coach…";
}

/** Let the waiting opponent reply: show it thinking, then slide its move in. */
async function continueGame() {
  if (busy || !state?.waiting) return;
  clearTimeout(autoContinueTimer);
  busy = true;
  stopSpeech();
  const before = state;
  const started = Date.now();
  if (before.settings.coachMode === "step") waitForCoach(lastCoachId(before));
  render({ thinking: true });
  try {
    const next = await backend.continue();
    const [lo, hi] = ENGINE_THINK_MS;
    await sleep(lo + Math.random() * (hi - lo) - (Date.now() - started));
    state = next;
    render({ animate: next.history.length > before.history.length ? next.lastMove : null });
  } catch (e) {
    awaitingCoach = null;
    render();
    $("status").textContent = (e as Error).message;
  } finally {
    busy = false;
  }
}

let autoContinueTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Step-by-step mode, after a good move: once the coach's comment has arrived and been read
 * out (or, when muted, had time to be read), the opponent replies by itself. After a mistake
 * the student always chooses.
 */
function scheduleAutoContinue() {
  clearTimeout(autoContinueTimer);
  const s = state;
  const w = s?.waiting;
  if (!s || !w || w.reason !== "step" || !coachReplied(s, w.afterCoachId) || busy || isBrowsing()) return;
  if (currentAudio || speechQueue.length || speakingId !== null) return; // called again when speech ends
  const comment = s.coach.at(-1)?.text ?? "";
  const delay = s.settings.speak ? 700 : Math.min(9000, 1200 + comment.length * 40);
  autoContinueTimer = setTimeout(() => {
    if (state?.waiting?.reason === "step" && !busy && !isBrowsing()) void continueGame();
  }, delay);
}

function onSquare(sq: string) {
  if (branch) {
    if (exploreBusy) return;
    pauseLine();
    const targets = legalTargets();
    if (selected && (targets[selected] ?? []).includes(sq)) {
      void exploreMove({ from: selected, to: sq });
      return;
    }
    selected = targets[sq] ? sq : null;
    render();
    return;
  }
  if (!state || busy || isBrowsing()) return;
  if (selected && (state.legalMoves[selected] ?? []).includes(sq)) {
    void playMove({ from: selected, to: sq });
    return;
  }
  selected = state.legalMoves[sq] ? sq : null;
  render();
}

/** Fetch state now (on a push from the server) as well as on the polling timer. */
async function refresh() {
  // While taking back, the server undoes the moves first and then analyses: show that straight away.
  if (busy && !takingBack) {
    setTimeout(() => void refresh(), 250);
    return;
  } // e.g. mid-move: catch up right after
  try {
    const s = await backend.state();
    if (takingBack && state && s.history.length >= state.history.length) return;
    if (!state || s.version !== state.version) {
      const moved = state && s.history.length > state.history.length;
      state = s;
      render({ animate: moved ? s.lastMove : null });
    }
  } catch {
    /* transient */
  }
}

async function poll() {
  if (!busy) {
    try {
      const s = await backend.state();
      if (!state || s.version !== state.version) {
        // Animate moves that arrive by polling, e.g. made from another client.
        const moved = state && s.history.length > state.history.length;
        state = s;
        render({ animate: moved ? s.lastMove : null });
      }
    } catch {
      /* transient */
    }
  }
  setTimeout(poll, backend.pollMs);
}

async function main() {
  const token = new URLSearchParams(location.search).get("token");
  backend = token ? browserBackend(token) : await appBackend();
  $("new-w").onclick = () => newGame("w");
  $("new-b").onclick = () => newGame("b");
  $("play-again").onclick = () => state && newGame(state.playerColor);
  $("play-other").onclick = () => state && newGame(state.playerColor === "w" ? "b" : "w");
  $("offer-draw").onclick = () => void endGame("draw");
  $("resign").onclick = () => void endGame("resign");
  $("takeback").onclick = () => void takeBack();
  $("nav-start").onclick = () => goTo(0);
  $("nav-prev").onclick = () => goTo(position() - 1);
  $("nav-next").onclick = () => goTo(position() + 1);
  $("nav-end").onclick = () => goTo(Infinity);
  $("what-if").onclick = () => startExploring();
  $("explore-exit").onclick = () => browseTo(Infinity);
  $("explore-again").onclick = () => {
    exploreNote = "";
    goTo(0);
  };
  $("explore-best").onclick = () => void nextClue();
  $("line-play").onclick = () => {
    if (!branch) return;
    if (playTimer !== undefined) pauseLine();
    else {
      if (branch.at === branch.plies.length) branch.at = 0;
      playLine();
    }
    render();
  };
  $("wait-allows").onclick = () => state?.waiting?.allows && openLine(state.waiting.allows);
  $("wait-better").onclick = () => state?.waiting?.better && openLine(state.waiting.better);
  $("hint").onclick = async () => {
    if (!state) return;
    waitForCoach(lastCoachId(state));
    setThinking("Coach is thinking");
    try {
      await backend.hint(state);
    } catch (e) {
      awaitingCoach = null;
      setThinking((e as Error).message, false);
    }
  };
  $("back-to-game").onclick = () => browseTo(Infinity);
  $("play-from-here").onclick = () => {
    if (viewPly === null || !state) return;
    const ply = viewPly;
    viewPly = null;
    if (state.settings.coachMode !== "ask") waitForCoach(lastCoachId(state));
    void act(() => backend.rewind(ply), { quiet: true });
  };
  $("continue").onclick = () => void continueGame();
  $("held-play").onclick = () => held && void playMove(held.move, { sure: true });
  $("held-cancel").onclick = () => {
    held = null;
    render();
  };
  $("skip-speech").onclick = () => skipSpeech();
  $("wait-takeback").onclick = () => void takeBack();
  document.addEventListener("keydown", (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (!state || tag === "INPUT" || tag === "SELECT") return;
    if ((e.key === " " || e.key === "Escape") && isSpeaking() && !(e.key === " " && state.waiting)) {
      e.preventDefault();
      skipSpeech();
      return;
    }
    if (e.key === " " && state.waiting && !isBrowsing()) {
      e.preventDefault();
      void continueGame();
      return;
    }
    if (e.key === "Escape" && branch) {
      browseTo(Infinity);
      return;
    }
    const at = position();
    const keys: Record<string, number> = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: Infinity };
    if (e.key in keys) {
      e.preventDefault();
      goTo(keys[e.key]);
    }
  });
  $("speak-toggle").onclick = () => {
    if (!state) return;
    const on = !state.settings.speak;
    if (!on) stopSpeech();
    void act(() => backend.settings({ speak: on }));
  };
  $<HTMLSelectElement>("voice").onchange = (e) => {
    const voice = (e.target as HTMLSelectElement).value;
    void act(() => backend.settings({ voice })).then(() => {
      const last = state?.coach.at(-1);
      if (last && state?.settings.speak) replay(last.id, { firstOnly: true }); // a taste of the new voice
    });
  };
  $("support").onclick = (e) => {
    if (!backend.openLink) return; // browser: the link opens in a new tab as usual
    e.preventDefault();
    backend.openLink((e.currentTarget as HTMLAnchorElement).href);
  };
  const themeEl = $("theme");
  for (const [name, [light, dark]] of Object.entries(THEMES)) {
    const b = document.createElement("button");
    b.className = "swatch";
    b.dataset.theme = name;
    b.dataset.tip = `${name[0].toUpperCase()}${name.slice(1)} board`;
    b.innerHTML = `<i style="background:${light}"></i><i style="background:${dark}"></i>`;
    b.onclick = () => applyTheme(name);
    themeEl.appendChild(b);
  }
  applyTheme(store("chess-tutor-theme") ?? "brown");

  // Popover menus: one open at a time; click outside or Escape closes.
  const menus: [string, string][] = [
    ["new-game", "new-menu"],
    ["end-game", "end-menu"],
    ["settings-btn", "settings-panel"],
  ];
  const closeMenus = () => {
    for (const [, m] of menus) $(m).classList.add("hidden");
  };
  for (const [btn, menu] of menus) {
    $(btn).onclick = (e) => {
      e.stopPropagation();
      const open = $(menu).classList.contains("hidden");
      closeMenus();
      hideTip();
      if (open) $(menu).classList.remove("hidden");
    };
    $(menu).onclick = (e) => e.stopPropagation();
  }
  document.addEventListener("click", closeMenus);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenus();
  });
  $("nw-icon").innerHTML = pieceSvg("w", "k");
  $("nb-icon").innerHTML = pieceSvg("b", "k");
  for (const id of ["new-w", "new-b", "offer-draw", "resign"]) $(id).addEventListener("click", closeMenus);
  $("coach-avatar").innerHTML = pieceSvg("w", "n");

  const speed = $<HTMLInputElement>("speed");
  speed.oninput = () => {
    $("speed-out").textContent = `${Number(speed.value).toFixed(1)}×`;
  };
  speed.onchange = () => {
    void act(() => backend.settings({ speed: Number(speed.value) })).then(() => {
      const last = state?.coach.at(-1);
      if (last && state?.settings.speak) replay(last.id, { firstOnly: true }); // a taste of the new speed
    });
  };
  $<HTMLInputElement>("move-sounds").checked = soundOn;
  $<HTMLInputElement>("move-sounds").onchange = (e) => {
    soundOn = (e.target as HTMLInputElement).checked;
    store("chess-tutor-sounds", soundOn ? "on" : "off");
    if (soundOn) tock(0);
  };
  $<HTMLInputElement>("show-hints").onchange = (e) => {
    showHints = (e.target as HTMLInputElement).checked;
    store("chess-tutor-hints", showHints ? "on" : "off");
  };
  $<HTMLSelectElement>("level").onchange = (e) =>
    void act(() => backend.settings({ level: Number((e.target as HTMLSelectElement).value) }));
  $<HTMLSelectElement>("coach-mode").onchange = (e) =>
    void act(() => backend.settings({ coachMode: (e.target as HTMLSelectElement).value as Settings["coachMode"] }));
  $<HTMLInputElement>("think-first").onchange = (e) =>
    void act(() => backend.settings({ thinkFirst: (e.target as HTMLInputElement).checked }));
  $<HTMLInputElement>("show-book").onchange = (e) =>
    void act(() => backend.settings({ showBook: (e.target as HTMLInputElement).checked }));
  $<HTMLInputElement>("show-eval").onchange = (e) =>
    void act(() => backend.settings({ showEval: (e.target as HTMLInputElement).checked }));
  $("ask").onsubmit = async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("question");
    const q = input.value.trim();
    if (!q || !state) return;
    input.value = "";
    waitForCoach(lastCoachId(state));
    try {
      const exploring =
        branch && branch.ply !== null
          ? { ply: branch.ply, moves: branch.plies.slice(0, branch.at).map((p) => p.san) }
          : undefined;
      const note = await backend.ask(q, state, exploring);
      if (awaitingCoach === null) setThinking(note, false);
    } catch (err) {
      setThinking((err as Error).message, false);
    }
  };
  window.addEventListener("resize", () => render());
  state = await backend.state();
  render();
  setTimeout(poll, backend.pollMs);
  backend.subscribe?.(() => void refresh());
}

main().catch((e) => {
  $("status").textContent = `Failed to start: ${(e as Error).message}`;
});
