import { cancellableEvents } from './core-client.js';

// Only for host-wide, actor-independent data. Each resolver authorizes before joining.
type Listener<T> = (frame: T) => void;
type Acquisition<T> = {
  controller: AbortController;
  result: Promise<T>;
  queries: number;
};

export class MetricsMonitor<T extends { available: boolean }> {
  private readonly listeners = new Map<Listener<T>, string>();
  private pending?: Acquisition<T>;
  private scheduled?: ReturnType<typeof setTimeout>;
  private pollSession?: symbol;
  private latest?: T;
  private sampledAt = 0;

  constructor(
    private readonly readHost: (
      actor: string,
      signal: AbortSignal,
    ) => Promise<Omit<T, 'available'>>,
    private readonly unavailable: () => T,
    private readonly interval = 2000,
  ) {}

  read(actor: string, { reuseLiveSample = false } = {}) {
    // A status query may join the running poll or use its current frame.
    // Never keep a cache after the last viewer leaves, or replay a failed frame.
    if (
      reuseLiveSample &&
      !this.pending &&
      this.latest?.available &&
      performance.now() - this.sampledAt < this.interval
    ) {
      return Promise.resolve(this.latest);
    }
    const sample = this.acquire(actor);
    sample.queries++;
    return sample.result.finally(() => {
      sample.queries--;
    });
  }

  private acquire(actor: string): Acquisition<T> {
    if (this.pending) return this.pending;
    const controller = new AbortController();
    const sample: Acquisition<T> = {
      controller,
      queries: 0,
      result: Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw controller.signal.reason;
          return this.readHost(actor, controller.signal);
        })
        .then((snapshot) => ({ ...snapshot, available: true }) as T)
        .finally(() => {
          if (this.pending === sample) this.pending = undefined;
        }),
    };
    this.pending = sample;
    return sample;
  }

  events(actor: string) {
    return cancellableEvents((signal) => this.frames(actor, signal));
  }

  // A subscriber retains only its newest frame, so a slow socket cannot queue history.
  private async *frames(actor: string, signal: AbortSignal) {
    if (signal.aborted) return;
    let pending = this.latest;
    let wake: (() => void) | undefined;
    const listener: Listener<T> = (frame) => {
      pending = frame;
      wake?.();
    };
    const stop = () => {
      if (this.listeners.delete(listener) && this.listeners.size === 0) {
        clearTimeout(this.scheduled);
        this.scheduled = undefined;
        this.latest = undefined;
        this.pollSession = undefined;

        // Keep an acquisition that is still serving a status query.
        if (this.pending?.queries === 0) {
          const sample = this.pending;
          this.pending = undefined;
          sample.controller.abort();
        }
      }
      wake?.();
    };
    this.listeners.set(listener, actor);
    signal.addEventListener('abort', stop, { once: true });
    if (!this.pollSession) {
      this.pollSession = Symbol();
      void this.poll(this.pollSession);
    }
    try {
      while (!signal.aborted) {
        if (pending !== undefined) {
          const frame = pending;
          pending = undefined;
          yield frame;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      }
    } finally {
      stop();
      signal.removeEventListener('abort', stop);
    }
  }

  private async poll(session: symbol) {
    const actor = this.listeners.values().next().value;
    if (this.pollSession !== session || actor === undefined) return;
    const started = performance.now();
    const frame = await this.acquire(actor).result.catch(this.unavailable);
    // An aborted poll must not publish a frame or schedule another read for a new session.
    if (this.pollSession !== session) return;
    this.sampledAt = started;
    this.latest = frame;
    for (const listener of this.listeners.keys()) listener(frame);
    this.scheduled = setTimeout(
      () => {
        this.scheduled = undefined;
        void this.poll(session);
      },
      Math.max(0, this.interval - (performance.now() - started)),
    );
  }
}
