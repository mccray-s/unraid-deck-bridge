import {
  Context,
  Field,
  ObjectType,
  ResolveField,
  Resolver,
  Subscription,
} from '@nestjs/graphql';
import {
  AuthAction,
  Resource,
  UsePermissions,
} from '@unraid/shared/use-permissions.directive.js';
import { callCore, cancellableEvents, principal } from './core-client.js';

@ObjectType()
class DeckBridgeVPNPeer {
  @Field(() => String) id!: string;
  @Field(() => String) name!: string;
  @Field(() => String, { nullable: true }) receivedBytes!: string | null;
  @Field(() => String, { nullable: true }) sentBytes!: string | null;
  @Field(() => String, { nullable: true }) lastHandshakeAt!: string | null;
}

@ObjectType()
class DeckBridgeVPNTunnel {
  @Field(() => String) name!: string;
  @Field(() => Boolean) active!: boolean;
  @Field(() => String) generation!: string;
  @Field(() => [DeckBridgeVPNPeer]) peers!: DeckBridgeVPNPeer[];
}

@ObjectType()
class DeckBridgeVPNSnapshot {
  @Field(() => Boolean) available!: boolean;
  @Field(() => String, { nullable: true }) collectedAt!: string | null;
  @Field(() => [DeckBridgeVPNTunnel]) tunnels!: DeckBridgeVPNTunnel[];
}

@ObjectType()
export class DeckBridgeVPNQueries {}

type HostSnapshot = Omit<DeckBridgeVPNSnapshot, 'available'>;
type VPNListener = (frame: DeckBridgeVPNSnapshot) => void;
type Acquisition = {
  controller: AbortController;
  result: Promise<DeckBridgeVPNSnapshot>;
  queries: number;
};

export class VPNMonitor {
  private readonly listeners = new Map<VPNListener, string>();
  private pending?: Acquisition;
  private scheduled?: ReturnType<typeof setTimeout>;
  private pollSession?: symbol;
  private latest?: DeckBridgeVPNSnapshot;

  constructor(
    private readonly readHost: (
      actor: string,
      signal: AbortSignal,
    ) => Promise<HostSnapshot>,
    private readonly interval = 2000,
  ) {}

  read(actor: string) {
    const sample = this.acquire(actor);
    sample.queries++;
    return sample.result.finally(() => {
      sample.queries--;
    });
  }

  private acquire(actor: string): Acquisition {
    if (this.pending) return this.pending;
    const controller = new AbortController();
    const sample: Acquisition = {
      controller,
      queries: 0,
      result: Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw controller.signal.reason;
          return this.readHost(actor, controller.signal);
        })
        .then((snapshot) => ({ ...snapshot, available: true }))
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
    const listener: VPNListener = (frame) => {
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
    const frame = await this.acquire(actor).result.catch(() => ({
      available: false,
      collectedAt: null,
      tunnels: [],
    }));
    // An aborted poll must not publish a frame or schedule another read for a new session.
    if (this.pollSession !== session) return;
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

const monitor = new VPNMonitor((actor, signal) =>
  callCore<HostSnapshot>(actor, '/vpn/status', undefined, 3000, signal),
);

@Resolver(() => DeckBridgeVPNQueries)
export class DeckBridgeVPNQueriesResolver {
  @ResolveField(() => DeckBridgeVPNSnapshot)
  @UsePermissions({ resource: Resource.NETWORK, action: AuthAction.READ_ANY })
  status(@Context() context: unknown) {
    return monitor.read(principal(context));
  }
}

@Resolver()
export class DeckBridgeVPNEventsResolver {
  @Subscription(() => DeckBridgeVPNSnapshot, {
    resolve: (frame: unknown) => frame,
  })
  @UsePermissions({ resource: Resource.NETWORK, action: AuthAction.READ_ANY })
  deckBridgeVPNMetrics(@Context() context: unknown) {
    return monitor.events(principal(context));
  }
}
