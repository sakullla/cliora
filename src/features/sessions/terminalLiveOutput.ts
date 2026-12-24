/**
 * Whether a terminal is producing output, for screens no adapter recognizes.
 *
 * Silence is the only evidence of a stop there, and an agent that pauses between chunks looks
 * the same as one that finished. The first quiet period stays short, so a single burst settles
 * quickly. A second burst is still ordinary; output that keeps coming back soon after a stop shows an
 * intermittent program, and only then does the quiet period grow. A submitted prompt, a shell
 * command boundary or a recognized idle screen starts over.
 *
 * The workbench marks a session unread when activity is reported while it is out of view. Work that
 * began in view and ends out of it needs that report at its end, so a stop says `true` once more
 * before `false` when something was drawn that the user has not seen. Nothing new, no reminder.
 */
const QUIET_MS = [1500, 1500, 4000, 8000] as const;
/** Output this soon after a stop counts as a resumption; later output is a new burst. */
const RESUME_MS = 15_000;

/** What new output did to the visible screen. `digits`: only a clock, a timer or a counter moved. */
export type ScreenChange = 'none' | 'digits' | 'content';

export class TerminalLiveOutput {
  private active = false;
  private known: boolean | null = null;
  private stood = false;
  private level = 0;
  private stoppedAt: number | null = null;
  private typed = false;
  /** Something was drawn while the session was out of view, and nobody was told since. */
  private unseen = false;
  private deadline = 0;
  private tickedAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly publish: (active: boolean) => void;
  private readonly inView: () => boolean;
  private readonly stillMs: number | undefined;

  /**
   * With `stillMs`, a screen read as working that does not move for that long is not believed any longer:
   * a turn moves its timer or spinner, while a prompt with similar wording waits for the user.
   */
  constructor(publish: (active: boolean) => void, inView: () => boolean, stillMs?: number) {
    this.publish = publish;
    this.inView = inView;
    this.stillMs = stillMs;
  }

  /** The working screen stood still for so long that it proves nothing. */
  get still(): boolean {
    return this.stood;
  }

  /** The adapter's read of the screen. A recognized state replaces the silence rule. */
  screen(known: boolean | null, change: ScreenChange = 'none'): void {
    const previous = this.known;
    this.known = known;
    if (known === null) {
      this.stood = false;
      // Recognition was lost while working: give the unknown screen a normal quiet period.
      if (previous !== null && this.active) this.arm();
      return;
    }
    if (known) {
      if (previous === true && change === 'none') return;
      if (change === 'digits') {
        // As in `tick`: a clock that moves every few seconds is not the timer of a turn.
        const ticking = this.ticks();
        if (previous === true && !ticking) return;
      }
      this.stood = false;
      if (change !== 'none') this.drawn();
      this.start();
      if (this.stillMs === undefined) clearTimeout(this.timer);
      else this.after(this.stillMs, () => { this.stood = true; });
      return;
    }
    this.stood = false;
    if (change === 'content') this.drawn();
    // A menu can replace a resting screen without any work in between.
    if (!this.active && change === 'content' && this.unseen) this.publish(true);
    this.settle(true);
  }

  /** Visible content changed on a screen that is not recognized. */
  output(): void {
    if (this.known !== null) return;
    this.drawn();
    this.start();
    this.arm();
  }

  /**
   * Only digits changed: a clock or a timer. A timer that keeps ticking is work in progress, but a
   * status line refreshed every few seconds neither starts activity nor earns a longer quiet period.
   */
  tick(): void {
    if (this.known !== null) return;
    const ticking = this.ticks();
    if (!this.active && !ticking) return;
    if (ticking) this.drawn();
    this.start();
    this.arm(Math.max(QUIET_MS[0], this.deadline - Date.now()));
  }

  /** The program itself reported the end of its work. This is the reminder; silence adds none. */
  finished(): void {
    this.unseen = false;
    this.publish(true);
    if (!this.active) this.publish(false);
  }

  /** The session came into view. */
  seen(): void {
    this.unseen = false;
  }

  /** The user typed: the echo that follows is not an agent resuming its work. */
  typing(): void {
    this.typed = true;
  }

  /** The user submitted input, so whatever ran before no longer describes this terminal. */
  submit(): void {
    this.boundary();
    this.output();
  }

  /** Earlier pauses say nothing about what runs from here on. */
  boundary(): void {
    this.level = 0;
    this.stoppedAt = null;
  }

  /** The process ended, the transport was lost or the terminal is going away. */
  end(): void {
    this.known = null;
    this.stood = false;
    this.settle(false);
  }

  private ticks(): boolean {
    const last = this.tickedAt;
    this.tickedAt = Date.now();
    return this.tickedAt - last <= QUIET_MS[0];
  }

  private drawn(): void {
    this.unseen = !this.inView();
  }

  private start(): void {
    if (this.active) return;
    const resumed = this.stoppedAt !== null && !this.typed && Date.now() - this.stoppedAt <= RESUME_MS;
    this.level = resumed ? Math.min(this.level + 1, QUIET_MS.length - 1) : 0;
    this.active = true;
    this.publish(true);
  }

  private arm(quiet: number = QUIET_MS[this.level]): void {
    this.after(quiet);
  }

  private after(quiet: number, before?: () => void): void {
    clearTimeout(this.timer);
    this.deadline = Date.now() + quiet;
    this.timer = setTimeout(() => {
      before?.();
      this.stoppedAt = Date.now();
      this.typed = false;
      this.stop(true);
    }, quiet);
  }

  /** A confirmed stop, unlike silence, leaves no doubt to remember. */
  private settle(completed: boolean): void {
    clearTimeout(this.timer);
    this.boundary();
    if (this.active || this.unseen) this.stop(completed);
  }

  private stop(completed: boolean): void {
    const remind = completed && this.active && this.unseen;
    this.active = false;
    this.unseen = false;
    if (remind) this.publish(true);
    this.publish(false);
  }
}
