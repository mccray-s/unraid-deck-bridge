import { MetricsMonitor } from './metrics.js';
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
import { callCore, principal } from './core-client.js';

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
export class VPNMonitor extends MetricsMonitor<DeckBridgeVPNSnapshot> {
  constructor(
    readHost: (actor: string, signal: AbortSignal) => Promise<HostSnapshot>,
    interval = 2000,
  ) {
    super(
      readHost,
      () => ({ available: false, collectedAt: null, tunnels: [] }),
      interval,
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
