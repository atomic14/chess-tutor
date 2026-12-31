// Does the coach help? A student played by Claude without any tools (so it sees the board much as a
// beginner does, and makes real mistakes) picks a move in each position twice: with the coach's comment
// and without it. If mistakes are more common with the comment, the coach's questions are misleading.
//
//   npm run coach:check -- positions.json [--repeat 2] [--student claude-haiku-5-5] [--out results.json]
//   npm run coach:check -- --games 4 [--moves 12]
//
// Uses the `claude` command, so it counts towards your Claude usage.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Chess } from "chess.js";

process.env.CHESS_TUTOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "coach-check-")); // never the real profile
const { INSTRUCTIONS, replyGuide } = await import("../src/coaching.js");
const { OpeningBook } = await import("../src/openings.js");
const { Tutor } = await import("../src/tutor.js");

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repeat: { type: "string", default: "1" },
    games: { type: "string", default: "0" },
    moves: { type: "string", default: "12" },
    student: { type: "string", default: "claude-haiku-5-5" },
    coach: { type: "string", default: "claude-opus-5-6" },
    out: { type: "string" },
  },
});
const AT_ONCE = 14;
const BAD = ["inaccuracy", "mistake", "blunder"];
const EMPTY = process.env.CHESS_TUTOR_HOME;

type Json = Record<string, unknown>;
let running = 0;
const queue: (() => void)[] = [];

/** One question to Claude with no tools, answered as JSON. */
async function ask(model: string, system: string, prompt: string, properties: Json, required: string[]): Promise<Json> {
  if (running >= AT_ONCE) await new Promise<void>((r) => queue.push(r));
  running++;
  try {
    return await new Promise((resolve, reject) => {
      const schema = JSON.stringify({ type: "object", properties, required, additionalProperties: false });
      const p = spawn(
        "claude",
        [
          "-p",
          "--model",
          model,
          "--tools",
          "",
          "--strict-mcp-config",
          "--setting-sources",
          "",
          "--no-session-persistence",
        ].concat(["--system-prompt", system, "--json-schema", schema, "--output-format", "json"]),
        { cwd: EMPTY, stdio: ["pipe", "pipe", "ignore"], timeout: 90_000 },
      );
      let out = "";
      p.stdout.on("data", (d) => {
        out += d;
      });
      p.on("error", reject);
      p.on("close", () => {
        try {
          resolve(JSON.parse(out).structured_output as Json);
        } catch {
          reject(new Error(`no answer from ${model}: ${out.slice(0, 200)}`));
        }
      });
      p.stdin.end(prompt);
    });
  } finally {
    running--;
    queue.shift()?.();
  }
}

const COACH = `${INSTRUCTIONS}\n\ncoach_say isn't connected here: give its message as your answer instead.`;
const STUDENT =
  "You are a beginner playing chess. You know the rules but often miss what the opponent can do next. Look at the board, decide quickly and pick one move.";

const comment = async (event: string) =>
  String(
    (
      await ask(
        opt.coach!,
        COACH,
        `<channel source="chess-tutor" event="move">\n${event}\n\n${replyGuide({ event: "move" }, { over: false, mode: "turn" })}\n</channel>`,
        { message: { type: "string" } },
        ["message"],
      )
    ).message,
  );

async function choose(fen: string, advice: string | null): Promise<string> {
  const c = new Chess(fen);
  const legal = c.moves();
  const prompt = `You play ${c.turn() === "w" ? "White (capital letters)" : "Black (small letters)"}.\n${c.ascii()}\n\nLegal moves: ${legal.join(", ")}\n${advice ? `\nYour coach says: "${advice}"\n` : ""}\nWhich move do you play?`;
  const { move } = await ask(opt.student!, STUDENT, prompt, { move: { type: "string", enum: legal } }, ["move"]);
  return String(move);
}

interface Result {
  fen: string;
  comment: string;
  with: { move: string; quality: string };
  without: { move: string; quality: string };
}
const results: Result[] = [];
type TutorType = Awaited<ReturnType<typeof Tutor.create>>;

/** One position: the coach comments, and the student chooses with and without hearing it. */
async function turn(tutor: TutorType, fen: string, event: string): Promise<Result> {
  const said = await comment(event);
  const [a, b] = await Promise.all([choose(fen, said), choose(fen, null)]);
  const judge = async (san: string) => {
    const m = new Chess(fen).move(san);
    return { move: san, quality: (await tutor.explore(fen, m)).quality as string };
  };
  const r = { fen, comment: said, with: await judge(a), without: await judge(b) };
  results.push(r);
  return r;
}

/** Several positions at a time, each worker with its own engine. */
async function workers(count: number, job: (tutor: TutorType) => Promise<boolean>) {
  await Promise.all(
    Array.from({ length: count }, async () => {
      const tutor = await Tutor.create(new OpeningBook());
      tutor.updateSettings({ coachMode: "turn", level: 6 });
      for (let more = true; more; )
        more = await job(tutor).catch((e) => {
          console.error((e as Error).message);
          return true;
        });
      tutor.engine?.quit();
    }),
  );
}

const started = Date.now();
if (positionals[0]) {
  const fens = JSON.parse(fs.readFileSync(positionals[0], "utf-8")) as string[];
  const todo = Array.from({ length: Number(opt.repeat) }, () => fens).flat();
  await workers(10, async (tutor) => {
    const fen = todo.shift();
    if (!fen) return false;
    await tutor.newGame(new Chess(fen).turn(), fen);
    const options = await tutor.currentOptions();
    await turn(tutor, fen, ["The opponent has replied.", options, "", tutor.game.describe()].join("\n"));
    return true;
  });
}
let games = Number(opt.games);
await workers(Math.min(games, 5), async (tutor) => {
  if (games-- <= 0) return false;
  let ev = await tutor.newGame("w");
  for (let i = 0; i < Number(opt.moves) && !tutor.game.isGameOver; i++) {
    const fen = tutor.game.fen;
    const r = await turn(tutor, fen, ev.text);
    // A mistake is counted, then the game goes on from the best move, so that one slip doesn't decide it.
    const best = (await tutor.analyse(fen))!.lines[0].san;
    const m = new Chess(fen).move(BAD.includes(r.with.quality) ? best : r.with.move);
    ev = await tutor.playerMove(m.from, m.to, m.promotion);
    if (tutor.game.waiting) ev = await tutor.continue();
  }
  return true;
});

const bad = (k: "with" | "without") => results.filter((r) => BAD.includes(r[k].quality)).length;
const pct = (n: number) => `${n} of ${results.length} (${Math.round((100 * n) / results.length)}%)`;
for (const r of results)
  if (BAD.includes(r.with.quality) && !BAD.includes(r.without.quality))
    console.log(`\nMISLED ${r.with.move} (${r.with.quality}; alone: ${r.without.move})\n  ${r.fen}\n  "${r.comment}"`);
console.log(`\nMistakes with the coach:    ${pct(bad("with"))}`);
console.log(`Mistakes without the coach: ${pct(bad("without"))}`);
console.log(`${Math.round((Date.now() - started) / 1000)}s`);
if (opt.out) fs.writeFileSync(opt.out, JSON.stringify(results, null, 1));
fs.rmSync(EMPTY, { recursive: true, force: true });
process.exit(0);
