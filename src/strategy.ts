// The long game: what the position asks for beyond the next move. Like the tactics, these are facts
// worked out from the board, so the coach can choose a plan without guessing at the position.
import { Chess, type Color, type PieceSymbol, SQUARES, type Square } from "chess.js";

const VALUE: Record<PieceSymbol, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAME: Record<PieceSymbol, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");
const other = (c: Color): Color => (c === "w" ? "b" : "w");
const FILES = "abcdefgh";
const fileOf = (s: string) => FILES.indexOf(s[0]);
const rankOf = (s: string) => Number(s[1]);
/** Rank counted from the side's own end: a pawn starts on 2 and queens on 8. */
const advance = (s: string, c: Color) => (c === "w" ? rankOf(s) : 9 - rankOf(s));
const isLight = (s: string) => (fileOf(s) + rankOf(s)) % 2 === 0;

interface Piece {
  type: PieceSymbol;
  color: Color;
  square: Square;
}

export type Phase = "opening" | "middlegame" | "endgame";

export interface SideFacts {
  points: number;
  king: Square;
  castled: boolean;
  canCastle: boolean;
  /** Files beside the king with no pawn of its own on them. */
  kingOpenFiles: string[];
  /** Knights and bishops still on their starting squares. */
  undeveloped: Square[];
  isolated: Square[];
  doubledFiles: string[];
  passed: Square[];
  rooks: number;
  knights: number;
  /** Rooks on files with no pawn of their own. */
  activeRooks: Square[];
  /** Squares in enemy territory, held by a pawn, that no enemy pawn can ever challenge. */
  outposts: Square[];
  bishopPair: boolean;
  /** A bishop with little room, behind its own blocked centre pawns. */
  badBishop: Square | null;
}

export interface Strategy {
  phase: Phase;
  queens: boolean;
  openFiles: string[];
  sides: Record<Color, SideFacts>;
}

const HOME_MINORS: Record<Color, [Square, PieceSymbol][]> = {
  w: [
    ["b1", "n"],
    ["c1", "b"],
    ["f1", "b"],
    ["g1", "n"],
  ],
  b: [
    ["b8", "n"],
    ["c8", "b"],
    ["f8", "b"],
    ["g8", "n"],
  ],
};

export function readStrategy(fen: string): Strategy {
  const c = new Chess(fen);
  const pieces: Piece[] = c.board().flatMap((row) => row.filter((p) => p !== null));
  const of = (color: Color, type: PieceSymbol) => pieces.filter((p) => p.color === color && p.type === type);
  const pawnOn = (color: Color, f: number) => of(color, "p").some((p) => fileOf(p.square) === f);
  const undeveloped = (color: Color) =>
    HOME_MINORS[color].filter(([s, t]) => c.get(s)?.type === t && c.get(s)?.color === color).map(([s]) => s);

  const bigPoints = (color: Color) =>
    pieces.filter((p) => p.color === color && p.type !== "p").reduce((n, p) => n + VALUE[p.type], 0);
  const queens = pieces.some((p) => p.type === "q");
  const asleep = undeveloped("w").length + undeveloped("b").length;
  const phase: Phase =
    Math.max(bigPoints("w"), bigPoints("b")) <= 13 || (!queens && bigPoints("w") + bigPoints("b") <= 32)
      ? "endgame"
      : asleep >= 3 && Number(fen.split(" ")[5]) <= 14
        ? "opening"
        : "middlegame";

  const side = (color: Color): SideFacts => {
    const enemy = other(color);
    const pawns = of(color, "p").map((p) => p.square);
    const enemyPawns = of(enemy, "p").map((p) => p.square);
    const king = of(color, "k")[0].square;
    const rights = c.getCastlingRights(color);
    const home = advance(king, color) === 1;
    const wing = fileOf(king) >= 6 || fileOf(king) <= 2;
    const outposts: Square[] = [];
    for (let f = 0; f < 8; f++)
      for (let r = 1; r <= 8; r++) {
        const s = `${FILES[f]}${r}` as Square;
        const a = advance(s, color);
        if (a < 4 || a > 6 || c.get(s)?.type === "p") continue;
        const held = pawns.some((p) => Math.abs(fileOf(p) - f) === 1 && advance(p, color) === a - 1);
        const challenged = enemyPawns.some((p) => Math.abs(fileOf(p) - f) === 1 && advance(p, color) > a);
        if (held && !challenged) outposts.push(s);
      }
    const bishops = of(color, "b").map((p) => p.square);
    // Pawns merely standing on its colour are no obstacle: they have to be stuck, and the bishop short of squares.
    const stuck = (p: Square) => enemyPawns.some((e) => e[0] === p[0] && advance(e, color) === advance(p, color) + 1);
    const bad = bishops.find(
      (b) =>
        pawns.filter((p) => isLight(p) === isLight(b) && fileOf(p) >= 2 && fileOf(p) <= 5 && stuck(p)).length >= 2 &&
        SQUARES.filter((s) => c.get(s)?.color !== color && c.attackers(s, color).includes(b)).length <= 4,
    );
    return {
      points: pieces.filter((p) => p.color === color).reduce((n, p) => n + VALUE[p.type], 0),
      king,
      castled: home && wing && !rights.k && !rights.q,
      canCastle: rights.k || rights.q,
      kingOpenFiles: [fileOf(king) - 1, fileOf(king), fileOf(king) + 1]
        .filter((f) => f >= 0 && f < 8 && !pawnOn(color, f))
        .map((f) => FILES[f]),
      undeveloped: undeveloped(color),
      isolated: pawns.filter((p) => !pawnOn(color, fileOf(p) - 1) && !pawnOn(color, fileOf(p) + 1)),
      doubledFiles: [...FILES].filter((f) => pawns.filter((p) => p[0] === f).length > 1),
      passed: pawns.filter(
        (p) =>
          !enemyPawns.some((e) => Math.abs(fileOf(e) - fileOf(p)) <= 1 && advance(e, color) > advance(p, color)) &&
          !pawns.some((o) => o[0] === p[0] && advance(o, color) > advance(p, color)),
      ),
      rooks: of(color, "r").length,
      knights: of(color, "n").length,
      activeRooks: of(color, "r")
        .map((p) => p.square)
        .filter((s) => !pawnOn(color, fileOf(s))),
      outposts,
      bishopPair: bishops.length === 2 && isLight(bishops[0]) !== isLight(bishops[1]) && of(enemy, "b").length < 2,
      badBishop: bad ?? null,
    };
  };
  return {
    phase,
    queens,
    openFiles: [...FILES].filter((_, f) => !pawnOn("w", f) && !pawnOn("b", f)),
    sides: { w: side("w"), b: side("b") },
  };
}

/** Plans that suit the position, most pressing first. */
export function aims(s: Strategy, me: Color): string[] {
  const mine = s.sides[me];
  const theirs = s.sides[other(me)];
  const lead = mine.points - theirs.points;
  const out: string[] = [];
  if (s.phase === "opening") {
    if (mine.undeveloped.length) out.push(`finish developing (still at home: ${mine.undeveloped.join(", ")})`);
    if (mine.canCastle) out.push("get the king castled");
  }
  if (lead >= 2) out.push("ahead on material: trade pieces (not pawns) when it's safe, and head for a won endgame");
  if (lead <= -2) out.push("behind on material: avoid trades, keep pieces active and make threats");
  if (s.phase === "endgame") {
    if (mine.passed.length)
      out.push(`push the passed pawn (${mine.passed.join(", ")}), with the king or a rook helping`);
    if (theirs.passed.length) out.push(`stop the enemy passed pawn (${theirs.passed.join(", ")})`);
    const central = fileOf(mine.king) >= 2 && fileOf(mine.king) <= 5 && advance(mine.king, me) >= 3;
    if (!s.queens && !central) out.push("bring the king towards the centre: it's a strong piece in the endgame");
  } else {
    if (s.phase === "middlegame" && mine.canCastle) out.push("get the king safe: it can still castle");
    const kingFile = fileOf(theirs.king);
    if (s.queens && s.phase === "middlegame" && kingFile >= 3 && kingFile <= 5)
      out.push(`the enemy king on ${theirs.king} is still in the centre: open lines towards it`);
    else if (s.queens && theirs.kingOpenFiles.length && s.phase === "middlegame")
      out.push(
        `the enemy king on ${theirs.king} has no pawn on the ${theirs.kingOpenFiles.join("- and ")}-file beside it: bring pieces that way`,
      );
    if (mine.passed.length)
      out.push(`support the passed pawn (${mine.passed.join(", ")}): it grows stronger with trades`);
  }
  const free = s.openFiles.filter((f) => !mine.activeRooks.some((r) => r[0] === f));
  if (free.length && mine.rooks > mine.activeRooks.length && s.phase !== "opening")
    out.push(`put a rook on the open ${free.join("- or ")}-file`);
  if (theirs.isolated.length && s.phase !== "opening")
    out.push(`gang up on a weak pawn: no enemy pawn can guard ${theirs.isolated.join(", ")}`);
  if (mine.outposts.length && mine.knights && s.phase !== "opening")
    out.push(`settle a knight on ${mine.outposts.join(" or ")}: no enemy pawn can chase it away`);
  if (mine.badBishop) out.push(`the bishop on ${mine.badBishop} is hemmed in by its own pawns: reroute or trade it`);
  return out.slice(0, 5);
}

function describeSide(s: Strategy, color: Color): string {
  const f = s.sides[color];
  const facts = [
    `king on ${f.king} (${f.castled ? "castled" : f.canCastle ? "not castled, still can" : "can't castle"}${s.phase !== "endgame" && f.kingOpenFiles.length ? `; no own pawn on the ${f.kingOpenFiles.join(", ")} file beside it` : ""})`,
  ];
  if (f.undeveloped.length) facts.push(`undeveloped: ${f.undeveloped.join(", ")}`);
  if (f.passed.length) facts.push(`passed pawns: ${f.passed.join(", ")}`);
  if (f.isolated.length) facts.push(`isolated pawns: ${f.isolated.join(", ")}`);
  if (f.doubledFiles.length) facts.push(`doubled pawns on: ${f.doubledFiles.join(", ")}`);
  if (f.activeRooks.length) facts.push(`rooks on open or half-open files: ${f.activeRooks.join(", ")}`);
  if (f.outposts.length) facts.push(`outposts: ${f.outposts.join(", ")}`);
  if (f.bishopPair) facts.push("has the bishop pair");
  if (f.badBishop) facts.push(`bad bishop: ${f.badBishop}`);
  return `- ${SIDE(color)}: ${facts.join("; ")}.`;
}

/** The long-term picture in words, for the coach. */
export function describeStrategy(fen: string, student: Color): string {
  const s = readStrategy(fen);
  const list = aims(s, student);
  return [
    `The long game (${s.phase}${s.openFiles.length ? `; open files: ${s.openFiles.join(", ")}` : ""}):`,
    describeSide(s, "w"),
    describeSide(s, "b"),
    ...(list.length ? [`Aims that suit the student, by rule of thumb: ${list.join("; ")}.`] : []),
  ].join("\n");
}

/** Changes when the position calls for a new plan: a new phase, queens off, material won or lost, a new passed pawn. */
export function planKey(fen: string, student: Color): string {
  const s = readStrategy(fen);
  const lead = s.sides[student].points - s.sides[other(student)].points;
  const files = (sq: Square[]) => sq.map((x) => x[0]).join("");
  return [
    s.phase,
    s.queens ? "queens" : "no queens",
    lead >= 2 ? "ahead" : lead <= -2 ? "behind" : "level",
    files(s.sides[student].passed),
    files(s.sides[other(student)].passed),
  ].join("|");
}

/** Every piece in contact with the enemy and every unguarded one, so lines of sight needn't be read off the diagram. */
export function describeContacts(fen: string): string {
  const c = new Chess(fen);
  const label = (sq: Square) => `${NAME[c.get(sq)!.type]} ${sq}`;
  const lines: string[] = [];
  for (const color of ["w", "b"] as Color[]) {
    const attacked: string[] = [];
    const unguarded: string[] = [];
    for (const p of c.board().flatMap((row) => row.filter((x) => x !== null))) {
      if (p.color !== color || p.type === "k") continue;
      const by = c.attackers(p.square, other(color)).map(label);
      const guards = c.attackers(p.square, color).map(label);
      if (by.length)
        attacked.push(`${label(p.square)} (by ${by.join(", ")}; guarded by ${guards.join(", ") || "nothing"})`);
      else if (!guards.length) unguarded.push(label(p.square));
    }
    lines.push(
      `- ${SIDE(color)}'s attacked pieces: ${attacked.join("; ") || "none"}. Not attacked, but unguarded: ${unguarded.join(", ") || "none"}.`,
    );
  }
  return [
    "Who attacks and guards what (complete; a pinned piece is still listed as a guard, so check Pins):",
    ...lines,
  ].join("\n");
}
