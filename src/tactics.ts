// What a move does, in plain facts: captures, checks (direct or discovered), new attacks,
// forks and pins. The coach uses this to name a tactic instead of guessing at it.
import { Chess, type Color, type PieceSymbol, type Square } from "chess.js";

const VALUE: Record<PieceSymbol, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
const NAME: Record<PieceSymbol, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const SIDE = (c: Color) => (c === "w" ? "White" : "Black");
const other = (c: Color): Color => (c === "w" ? "b" : "w");

/** The move before, as far as recaptures go. */
export interface LastMove {
  to: string;
  captured?: PieceSymbol;
}

export interface PieceAt {
  piece: PieceSymbol;
  square: Square;
}

export interface Pin {
  /** The side whose piece is pinned. */
  color: Color;
  pinned: PieceAt;
  by: PieceAt;
  /** What it's pinned to: the king (it can't legally move) or the queen. */
  to: PieceAt;
}

const pieceAt = (c: Chess, sq: Square): PieceAt => ({ piece: c.get(sq)!.type, square: sq });
const isSlider = (p: PieceSymbol) => p === "b" || p === "r" || p === "q";

function squaresOf(c: Chess, color: Color, type?: PieceSymbol): Square[] {
  const out: Square[] = [];
  for (const row of c.board())
    for (const p of row) if (p && p.color === color && (!type || p.type === type)) out.push(p.square);
  return out;
}

/** Pieces pinned to their king, or to their queen by something cheaper, for both sides. */
export function findPins(fen: string): Pin[] {
  const base = new Chess(fen);
  const pins: Pin[] = [];
  for (const color of ["w", "b"] as Color[]) {
    const enemy = other(color);
    const targets = [...squaresOf(base, color, "k"), ...squaresOf(base, color, "q")];
    for (const sq of squaresOf(base, color)) {
      const p = base.get(sq)!;
      if (p.type === "k") continue;
      const probe = new Chess(fen);
      probe.remove(sq);
      for (const t of targets) {
        if (t === sq) continue;
        const target = base.get(t)!;
        const before = new Set(base.attackers(t, enemy));
        for (const a of probe.attackers(t, enemy)) {
          if (before.has(a)) continue;
          const by = base.get(a)!;
          if (!isSlider(by.type)) continue;
          if (target.type === "q" && VALUE[by.type] >= VALUE.q) continue; // queen for queen isn't a pin
          pins.push({
            color,
            pinned: { piece: p.type, square: sq },
            by: { piece: by.type, square: a },
            to: pieceAt(base, t),
          });
        }
      }
    }
  }
  return pins;
}

export function describePin(p: Pin): string {
  return `${SIDE(p.color)} ${NAME[p.pinned.piece]} on ${p.pinned.square} is pinned to its ${NAME[p.to.piece]} by the ${NAME[p.by.piece]} on ${p.by.square}${p.to.piece === "k" ? " (it can't move off the line)" : ""}`;
}

export function describePins(pins: Pin[]): string {
  return pins.map(describePin).join("\n");
}

export interface Target extends PieceAt {
  /** Defended by its own side after the move. */
  defended: boolean;
}

export interface MoveEffect {
  san: string;
  color: Color;
  piece: PieceSymbol;
  from: Square;
  to: Square;
  captured: Target | null;
  /** The capture takes back on the square the previous move landed on. */
  recapture: boolean;
  check: boolean;
  mate: boolean;
  /** Pieces giving check; discovered = not the piece that moved. */
  checkers: (PieceAt & { discovered: boolean })[];
  /** Enemy pieces the moved piece newly attacks, where that's a real threat (undefended or worth more). */
  attacks: Target[];
  /** Enemy pieces newly attacked by another piece because this one moved out of the way. */
  discovered: { by: PieceAt; target: Target }[];
  /** Pins against the opponent that this move creates. */
  pins: Pin[];
  /** The moved piece threatens two or more things at once (check counts). */
  fork: boolean;
  promotion: PieceSymbol | null;
  /** Short tags for the tactics involved, most important first. */
  motifs: string[];
}

/** Facts about `move` (SAN or {from,to}) played in `fen`. Throws if illegal. */
export function moveEffect(
  fen: string,
  move: string | { from: string; to: string; promotion?: string },
  /** The previous move: taking back on its square after it took as much is a recapture, not a free piece. */
  last?: LastMove,
): MoveEffect {
  const before = new Chess(fen);
  const after = new Chess(fen);
  const m = after.move(move);
  const me = m.color;
  const enemy = other(me);
  const threatening = (attackerValue: number, t: Target) => !t.defended || VALUE[t.piece] > attackerValue;

  let captured: Target | null = null;
  if (m.captured) {
    const sq = (m.isEnPassant() ? `${m.to[0]}${m.from[1]}` : m.to) as Square;
    captured = { piece: m.captured, square: sq, defended: before.attackers(sq, enemy).length > 0 };
  }

  const mate = after.isCheckmate();
  const kingSq = squaresOf(after, enemy, "k")[0];
  const checkers = after.inCheck()
    ? after.attackers(kingSq, me).map((s) => ({ ...pieceAt(after, s), discovered: s !== m.to }))
    : [];

  const attacks: Target[] = [];
  const discovered: { by: PieceAt; target: Target }[] = [];
  for (const sq of squaresOf(after, enemy)) {
    const p = after.get(sq)!;
    if (p.type === "k") continue;
    const target: Target = { piece: p.type, square: sq, defended: after.attackers(sq, enemy).length > 0 };
    const was = new Set(before.attackers(sq, me));
    for (const a of after.attackers(sq, me)) {
      const by = after.get(a)!;
      if (!threatening(VALUE[by.type], target)) continue;
      if (a === m.to) {
        if (!was.has(m.from)) attacks.push(target);
      } else if (!was.has(a)) discovered.push({ by: { piece: by.type, square: a }, target });
    }
  }

  const pinKey = (p: Pin) => `${p.pinned.square}${p.by.square}${p.to.square}`;
  const oldPins = new Set(findPins(fen).map(pinKey));
  const pins = mate ? [] : findPins(after.fen()).filter((p) => p.color === enemy && !oldPins.has(pinKey(p)));

  if (mate) {
    attacks.length = 0; // nothing else matters
    discovered.length = 0;
  }
  const movedChecks = checkers.some((c) => !c.discovered);
  const fork = attacks.length + (movedChecks ? 1 : 0) >= 2;

  const motifs: string[] = [];
  if (mate) motifs.push("checkmate");
  if (fork) motifs.push("fork");
  if (checkers.some((c) => c.discovered) || discovered.length) motifs.push("discovered attack");
  if (pins.length) motifs.push("pin");
  const recapture =
    captured !== null &&
    last !== undefined &&
    captured.square === last.to &&
    last.captured !== undefined &&
    VALUE[last.captured] >= VALUE[captured.piece];
  if (captured && !recapture && !captured.defended) motifs.push("hanging piece");
  else if (captured && VALUE[captured.piece] > VALUE[m.piece]) motifs.push("winning exchange");
  if (m.promotion) motifs.push("promotion");

  return {
    san: m.san,
    color: me,
    piece: m.piece,
    from: m.from,
    to: m.to,
    captured,
    recapture,
    check: after.inCheck(),
    mate,
    checkers,
    attacks,
    discovered,
    pins,
    fork,
    promotion: m.promotion ?? null,
    motifs,
  };
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const targetText = (t: Target) => `the ${NAME[t.piece]} on ${t.square}${t.defended ? "" : " (undefended)"}`;

/** One sentence on what a move does, e.g. "Nd6+: knight to d6, discovered check from the rook on c1; forks ...". */
export function describeEffect(e: MoveEffect): string {
  const parts: string[] = [];
  let head = `${NAME[e.piece]} ${e.from}-${e.to}`;
  if (e.captured)
    head += e.recapture ? `, recapturing the ${NAME[e.captured.piece]}` : `, taking ${targetText(e.captured)}`;
  if (e.promotion) head += `, promoting to a ${NAME[e.promotion]}`;
  parts.push(head);
  if (e.mate) parts.push("checkmate");
  else if (e.check) {
    const direct = e.checkers.filter((c) => !c.discovered);
    const disc = e.checkers.filter((c) => c.discovered);
    if (direct.length && disc.length)
      parts.push(`double check (the ${NAME[e.piece]} and the ${NAME[disc[0].piece]} on ${disc[0].square})`);
    else if (disc.length) parts.push(`discovered check from the ${NAME[disc[0].piece]} on ${disc[0].square}`);
    else parts.push("check");
  }
  if (e.attacks.length)
    parts.push(
      `${e.fork ? "a fork: it attacks" : "it attacks"} ${list([...(e.check && e.checkers.some((c) => !c.discovered) ? ["the king"] : []), ...e.attacks.map(targetText)])}`,
    );
  for (const d of e.discovered)
    parts.push(`uncovers an attack by the ${NAME[d.by.piece]} on ${d.by.square} on ${targetText(d.target)}`);
  for (const p of e.pins)
    parts.push(`pins the ${NAME[p.pinned.piece]} on ${p.pinned.square} to the ${NAME[p.to.piece]}`);
  return `${e.san}: ${parts.join("; ")}`;
}

/**
 * The tactics in an engine line: what the first move does, and the mover's next move if
 * the first is quiet (e.g. a check that sets up a capture). Lines are in SAN from `fen`.
 */
export function lineTactics(fen: string, line: string[], last?: LastMove): { text: string; motifs: string[] } | null {
  if (!line.length) return null;
  const c = new Chess(fen);
  try {
    const first = moveEffect(c.fen(), line[0], last);
    if (first.motifs.length || line.length < 3) return { text: describeEffect(first), motifs: first.motifs };
    c.move(line[0]);
    const second = c.move(line[1]);
    const third = moveEffect(c.fen(), line[2], second);
    return {
      text: `${describeEffect(first)}; then after ${line[1]}, ${describeEffect(third)}`,
      motifs: third.motifs,
    };
  } catch {
    return null;
  }
}
