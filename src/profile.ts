// The student's recurring patterns across games: which tactics keep catching them out,
// and which they keep missing. Stored locally as JSON (CHESS_TUTOR_HOME, default ~/.chess-tutor).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MistakeRecord {
  game: string;
  date: string;
  move: string;
  classification: string;
  /** Tactics the opponent's refutation used, e.g. "fork". */
  motifs: string[];
  /** Tactics the student's best move had and they missed. */
  missed: string[];
  best: string;
}

export interface GameRecord {
  id: string;
  date: string;
  color: "w" | "b";
  level: number;
  result: string | null;
}

/** A position the student explored with What if? before choosing. The position is kept so it can be practised. */
export interface UnsureRecord {
  game: string;
  date: string;
  move: string;
  fen: string;
  phase: string;
  tried: string[];
  /** How good the first move they tried was, unless they'd been shown it. */
  first?: string;
  revealed: boolean;
  classification: string;
  best: string;
}

interface ProfileData {
  version: 1;
  games: GameRecord[];
  mistakes: MistakeRecord[];
  unsure: UnsureRecord[];
}

const MAX_GAMES = 200;
const MAX_MISTAKES = 1000;
const MAX_UNSURE = 1000;

const file = () => path.join(process.env.CHESS_TUTOR_HOME ?? path.join(os.homedir(), ".chess-tutor"), "profile.json");

export class Profile {
  private data: ProfileData = { version: 1, games: [], mistakes: [], unsure: [] };
  private loadedFrom: string | null = null;

  private load() {
    const f = file();
    if (this.loadedFrom === f) return;
    this.loadedFrom = f;
    try {
      const d = JSON.parse(fs.readFileSync(f, "utf-8")) as ProfileData;
      if (d.version === 1)
        this.data = { version: 1, games: d.games ?? [], mistakes: d.mistakes ?? [], unsure: d.unsure ?? [] };
    } catch {
      this.data = { version: 1, games: [], mistakes: [], unsure: [] };
    }
  }

  private save() {
    const f = file();
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(this.data));
      fs.renameSync(`${f}.tmp`, f);
    } catch (e) {
      console.error("[chess-tutor] couldn't save the student profile:", e);
    }
  }

  startGame(g: Omit<GameRecord, "date" | "result">) {
    this.load();
    this.data.games.push({ ...g, date: new Date().toISOString(), result: null });
    this.data.games = this.data.games.slice(-MAX_GAMES);
    this.save();
  }

  finishGame(id: string, result: string) {
    this.load();
    const g = this.data.games.find((x) => x.id === id);
    if (!g || g.result === result) return;
    g.result = result;
    this.save();
  }

  recordMistake(m: Omit<MistakeRecord, "date">) {
    this.load();
    this.data.mistakes.push({ ...m, date: new Date().toISOString() });
    this.data.mistakes = this.data.mistakes.slice(-MAX_MISTAKES);
    this.save();
  }

  recordUnsure(u: Omit<UnsureRecord, "date">) {
    this.load();
    this.data.unsure.push({ ...u, date: new Date().toISOString() });
    this.data.unsure = this.data.unsure.slice(-MAX_UNSURE);
    this.save();
  }

  /** Mistakes from the last `games` games, most recent last. */
  recent(games = 10): { games: GameRecord[]; mistakes: MistakeRecord[]; unsure: UnsureRecord[] } {
    this.load();
    const gs = this.data.games.slice(-games);
    const ids = new Set(gs.map((g) => g.id));
    return {
      games: gs,
      mistakes: this.data.mistakes.filter((m) => ids.has(m.game)),
      unsure: this.data.unsure.filter((u) => ids.has(u.game)),
    };
  }

  /** How often the student's first idea in What if? was sound, this game against the ones before; null without any. */
  firstIdeas(game: string, games = 10): string | null {
    this.load();
    const ids = this.data.games.filter((g) => g.id !== game).slice(-games);
    const before = new Set(ids.map((g) => g.id));
    const score = (us: UnsureRecord[]) => {
      // A position they took back to counts once, by what they thought of first.
      const firsts = [...new Map([...us].reverse().map((u) => [`${u.game} ${u.fen}`, u])).values()].flatMap((u) =>
        u.first ? [u.first] : [],
      );
      const sound = firsts.filter((q) => ["book", "best", "good"].includes(q)).length;
      const best = firsts.filter((q) => ["book", "best"].includes(q)).length;
      return { n: firsts.length, sound, best };
    };
    const now = score(this.data.unsure.filter((u) => u.game === game));
    if (!now.n) return null;
    const old = score(this.data.unsure.filter((u) => before.has(u.game)));
    return `First ideas in What if?: the first move they tried was sound ${now.sound} of ${now.n} times this game (the best move ${now.best} times).${old.n ? ` In the games before: ${old.sound} of ${old.n}.` : ""}`;
  }

  /** The recurring patterns, in words, or null if there isn't enough history. */
  summary(games = 10, excludeGame?: string): string | null {
    const { games: gs, mistakes: all, unsure: allUnsure } = this.recent(games);
    const unsure = allUnsure.filter((u) => u.game !== excludeGame);
    const mistakes = all.filter((m) => m.game !== excludeGame);
    const played = gs.filter((g) => g.id !== excludeGame).length;
    if (played < 1) return null;
    const tally = (key: "motifs" | "missed") => {
      const counts = new Map<string, { n: number; games: Set<string>; example: MistakeRecord }>();
      for (const m of mistakes)
        for (const t of new Set(m[key])) {
          const c = counts.get(t) ?? { n: 0, games: new Set(), example: m };
          c.n++;
          c.games.add(m.game);
          c.example = m;
          counts.set(t, c);
        }
      return [...counts.entries()].filter(([, c]) => c.n >= 2).sort((a, b) => b[1].n - a[1].n);
    };
    const fell = tally("motifs").slice(0, 4);
    const missed = tally("missed").slice(0, 3);
    if (!fell.length && !missed.length && unsure.length < 3) return null;
    const lines = [
      `Student profile, last ${played} game${played === 1 ? "" : "s"} (${mistakes.length} inaccuracies or worse):`,
    ];
    for (const [t, c] of fell)
      lines.push(
        `- Fell for: ${t}, ${c.n} times in ${c.games.size} game${c.games.size === 1 ? "" : "s"} (latest: ${c.example.move}, best was ${c.example.best})`,
      );
    for (const [t, c] of missed)
      lines.push(
        `- Missed their own: ${t}, ${c.n} times (latest: played ${c.example.move} instead of ${c.example.best})`,
      );
    if (unsure.length >= 3) {
      const phases = new Map<string, number>();
      for (const u of unsure) phases.set(u.phase, (phases.get(u.phase) ?? 0) + 1);
      const split = [...phases].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p} ${n}`);
      lines.push(`- Wasn't sure what to play (used What if? first) ${unsure.length} times: ${split.join(", ")}.`);
    }
    return lines.join("\n");
  }
}
