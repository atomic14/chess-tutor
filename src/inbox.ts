// Decides when the coach (Claude) hears about events. Claude works through channel messages one
// at a time, so pushing every move while it is still thinking about an earlier one makes it
// comment on positions the student has left. Instead: one event at a time, and while the coach
// is busy keep only the newest.
import type { CoachEvent } from "./tutor.js";

/** How long to wait for a comment before assuming the coach isn't going to make one. */
export const COACH_BUSY_MS = 45_000;

type Push = (text: string, meta: Record<string, string>) => Promise<void>;

/** What to do with a message from the coach. */
export type Verdict =
  | { show: true /** The position changed since the coach was asked: arrows no longer apply. */; moved: boolean }
  | { show: false /** The event to comment on instead. */; latest: string };

export class CoachInbox {
  /** What the coach is working on, or null when it's free. */
  private busy: "event" | "question" | null = null;
  private held: CoachEvent | null = null;
  /** Short descriptions of events the coach never saw, oldest first. */
  private skipped: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private action: Promise<unknown> = Promise.resolve();

  constructor(private readonly push: Push) {}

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
    await this.send(ev.text, ev.meta, "event");
  }

  /** Questions always go straight through; `text` includes the current position, so it replaces anything held. */
  async question(text: string, event = "question") {
    this.clear();
    await this.send(text, { event }, "question");
  }

  /** The coach has something to say: is it still about the position on the board? */
  async comment(): Promise<Verdict> {
    await this.action; // a move being processed right now makes the comment out of date too
    if (this.held && this.busy !== "question") {
      const { text } = this.take(this.held);
      this.setBusy("event");
      return { show: false, latest: text };
    }
    // The answer to a question is still wanted after another move; the move is sent on afterwards.
    const next = this.held;
    this.setBusy(null);
    if (next) {
      const ev = this.take(next);
      await this.send(ev.text, ev.meta, "event");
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

  private async send(text: string, meta: Record<string, string>, kind: "event" | "question") {
    this.setBusy(kind);
    await this.push(text, meta);
  }

  private setBusy(kind: "event" | "question" | null) {
    this.busy = kind;
    clearTimeout(this.timer);
    if (!kind) return;
    this.timer = setTimeout(() => {
      this.busy = null;
      if (!this.held) return;
      const ev = this.take(this.held);
      void this.send(ev.text, ev.meta, "event");
    }, COACH_BUSY_MS);
    this.timer.unref();
  }
}

function label({ meta }: CoachEvent): string {
  const what = meta.event === "opponent_move" ? "continued; opponent played" : meta.event;
  return [what, meta.move, meta.quality && `(${meta.quality})`].filter(Boolean).join(" ");
}
