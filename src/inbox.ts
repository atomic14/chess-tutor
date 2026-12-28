// Decides when the coach (Claude) hears about events. Claude works through channel messages one
// at a time, so pushing every move while it is still thinking about an earlier one makes it
// comment on positions the student has left. Instead: one event at a time, and while the coach
// is busy keep only the newest.
import type { ShownLine } from "./lines.js";
import type { CoachEvent } from "./tutor.js";

/** How long to wait for a comment before assuming the coach isn't going to make one. */
export const COACH_BUSY_MS = 45_000;

type Push = (text: string, meta: Record<string, string>) => Promise<void>;

/** What to do with a message from the coach. */
export type Verdict =
  | {
      show: true;
      /** The position changed since the coach was asked: arrows no longer apply. */
      moved: boolean;
      /** The comment explains a mistake the student has just taken back. */
      takenBack?: { move: string; line?: ShownLine };
    }
  | { show: false /** The event to comment on instead. */; latest: string };

export class CoachInbox {
  /** What the coach is working on, or null when it's free. */
  private busy: "event" | "question" | null = null;
  /** The event the coach is working on. */
  private current: CoachEvent | null = null;
  private held: CoachEvent | null = null;
  /** Short descriptions of events the coach never saw, oldest first. */
  private skipped: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private action: Promise<unknown> = Promise.resolve();

  /** `guide` gives the rules for answering an event; they're added to the end of it. */
  constructor(
    private readonly push: Push,
    private readonly guide: (meta: Record<string, string>) => string = () => "",
  ) {}

  /** Run a game action from the board and pass on the event it produces. */
  run(fn: () => Promise<CoachEvent>): Promise<void> {
    const done = fn().then((ev) => this.deliver(ev));
    const settled = done.catch(() => {});
    this.action = Promise.all([this.action, settled]);
    return done;
  }

  private async deliver(ev: CoachEvent) {
    if (!ev.notify) {
      // Not worth a comment, but the game has moved on from anything held.
      this.clear();
      return;
    }
    if (this.busy) {
      if (ev.meta.event === "new_game") this.skipped = [];
      else if (this.held) this.skipped.push(label(this.held));
      this.held = ev;
      return;
    }
    await this.send(ev, "event");
  }

  /** Questions always go straight through; `text` includes the current position, so it replaces anything held. */
  async question(text: string, event = "question") {
    this.clear();
    await this.send({ text, meta: { event }, notify: true }, "question");
  }

  /** The coach has something to say: is it still about the position on the board? */
  async comment(): Promise<Verdict> {
    await this.action; // a move being processed right now makes the comment out of date too
    const was = this.current;
    // They took the mistake back while the coach was explaining it, and nothing else has happened:
    // the explanation is still what they need, and it does for the take back too.
    if (
      this.busy === "event" &&
      was?.meta.waiting === "mistake" &&
      this.held?.meta.event === "takeback" &&
      !this.skipped.length
    ) {
      this.clear();
      this.setBusy(null);
      return { show: true, moved: true, takenBack: { move: was.meta.move, line: was.line } };
    }
    if (this.held && this.busy !== "question") {
      const latest = this.take(this.held);
      this.setBusy("event", latest);
      return { show: false, latest: this.withGuide(latest) };
    }
    // The answer to a question is still wanted after another move; the move is sent on afterwards.
    const next = this.held;
    this.setBusy(null);
    if (next) {
      await this.send(this.take(next), "event");
    }
    return { show: true, moved: next !== null };
  }

  /** Forget held events, e.g. because the coach itself has just changed the position. */
  clear() {
    this.held = null;
    this.skipped = [];
  }

  private take(ev: CoachEvent): CoachEvent {
    const text = this.skipped.length
      ? `Since your last comment the student also did this (no need to comment on each): ${this.skipped.join("; ")}.\n\n${ev.text}`
      : ev.text;
    this.clear();
    return { ...ev, text };
  }

  private withGuide({ text, meta }: CoachEvent): string {
    const guide = this.guide(meta);
    return guide ? `${text}\n\n${guide}` : text;
  }

  private async send(ev: CoachEvent, kind: "event" | "question") {
    this.setBusy(kind, ev);
    await this.push(this.withGuide(ev), ev.meta);
  }

  private setBusy(kind: "event" | "question" | null, ev: CoachEvent | null = null) {
    this.busy = kind;
    this.current = ev;
    clearTimeout(this.timer);
    if (!kind) return;
    this.timer = setTimeout(() => {
      this.busy = null;
      if (!this.held) return;
      void this.send(this.take(this.held), "event");
    }, COACH_BUSY_MS);
    this.timer.unref();
  }
}

function label({ meta }: CoachEvent): string {
  const what = meta.event === "opponent_move" ? "continued; opponent played" : meta.event;
  return [what, meta.move, meta.quality && `(${meta.quality})`].filter(Boolean).join(" ");
}
