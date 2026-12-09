/**
 * Event-loop lag sampler: a timer that asks "how late was I?".
 *
 * A Node process whose loop is blocked (a runaway synchronous loop, a gigantic
 * JSON.parse, a regex gone catastrophic) still looks alive to every check that
 * only needs the TCP socket open. The lag of a repeating timer is the cheapest
 * honest measure of it: the timer is due every `SAMPLE_INTERVAL_MS`, and however
 * late it actually runs is how long nothing else could run.
 *
 * Process-local by design (it measures THIS replica's loop) and `unref()`-ed, so
 * it never keeps a shutting-down process alive.
 */

const SAMPLE_INTERVAL_MS = 500;
/** Samples older than this are discarded. Must exceed the largest window asked for. */
const RETAIN_MS = 60_000;

interface Sample {
  at: number;
  lagMs: number;
}

export class EventLoopLagMonitor {
  private timer: NodeJS.Timeout | null = null;
  private lastTickAt = Date.now();
  private samples: Sample[] = [];

  start(): void {
    if (this.timer) return;
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => {
      const now = Date.now();
      const lagMs = Math.max(0, now - this.lastTickAt - SAMPLE_INTERVAL_MS);
      this.lastTickAt = now;
      this.samples.push({ at: now, lagMs });
      const cutoff = now - RETAIN_MS;
      let drop = 0;
      while (drop < this.samples.length && (this.samples[drop] as Sample).at < cutoff) drop += 1;
      if (drop > 0) this.samples = this.samples.slice(drop);
    }, SAMPLE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The worst lag seen in the last `windowMs`. Also counts the tick that is
   * overdue RIGHT NOW (a loop that is still blocked has not recorded a sample
   * yet, so the samples alone would under-report it).
   */
  worstLagMs(windowMs: number): number {
    const now = Date.now();
    let worst = Math.max(0, now - this.lastTickAt - SAMPLE_INTERVAL_MS);
    const since = now - windowMs;
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      const s = this.samples[i] as Sample;
      if (s.at < since) break;
      if (s.lagMs > worst) worst = s.lagMs;
    }
    return Math.round(worst);
  }
}
