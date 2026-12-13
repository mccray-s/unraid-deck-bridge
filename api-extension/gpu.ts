import { GraphQLError } from 'graphql';
import { MetricsMonitor } from './metrics.js';
import {
  Context,
  Field,
  Float,
  Int,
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
class DeckBridgeGPUDevice {
  @Field(() => String) id!: string;
  @Field(() => String) vendor!: string;
  @Field(() => String) model!: string;
  @Field(() => String) driver!: string;
  @Field(() => String) pciAddress!: string;
  @Field(() => String) status!: string;
  @Field(() => Boolean) integrated!: boolean;
  @Field(() => Float, { nullable: true }) utilizationPercent!: number | null;
  @Field(() => Float, { nullable: true }) memoryUsedMiB!: number | null;
  @Field(() => Float, { nullable: true }) memoryTotalMiB!: number | null;
  @Field(() => Float, { nullable: true }) memoryPercent!: number | null;
  @Field(() => Float, { nullable: true }) encoderPercent!: number | null;
  @Field(() => Float, { nullable: true }) decoderPercent!: number | null;
  @Field(() => Float, { nullable: true }) renderPercent!: number | null;
  @Field(() => Float, { nullable: true }) videoPercent!: number | null;
  @Field(() => Float, { nullable: true }) videoEnhancePercent!: number | null;
  @Field(() => Float, { nullable: true }) blitterPercent!: number | null;
  @Field(() => Float, { nullable: true }) computePercent!: number | null;
  @Field(() => Float, { nullable: true }) imcReadMiBps!: number | null;
  @Field(() => Float, { nullable: true }) imcWriteMiBps!: number | null;
  @Field(() => Float, { nullable: true }) interruptsPerSecond!: number | null;
  @Field(() => Float, { nullable: true }) temperatureC!: number | null;
  @Field(() => Float, { nullable: true }) fanPercent!: number | null;
  @Field(() => Float, { nullable: true }) fanRPM!: number | null;
  @Field(() => Float, { nullable: true }) powerW!: number | null;
  @Field(() => Float, { nullable: true }) powerLimitW!: number | null;
  @Field(() => Float, { nullable: true }) clockMHz!: number | null;
  @Field(() => Float, { nullable: true }) memoryClockMHz!: number | null;
  @Field(() => Float, { nullable: true }) pcieGeneration!: number | null;
  @Field(() => Float, { nullable: true }) pcieMaxGeneration!: number | null;
  @Field(() => Float, { nullable: true }) pcieWidth!: number | null;
  @Field(() => Float, { nullable: true }) pcieMaxWidth!: number | null;
  @Field(() => Float, { nullable: true }) rxMBps!: number | null;
  @Field(() => Float, { nullable: true }) txMBps!: number | null;
  @Field(() => String, { nullable: true }) performanceState!: string | null;
  @Field(() => String, { nullable: true }) throttleReason!: string | null;
  @Field(() => Int, { nullable: true }) processCount!: number | null;
}

@ObjectType()
class DeckBridgeGPUSnapshot {
  @Field(() => Boolean) available!: boolean;
  @Field(() => String, { nullable: true }) collectedAt!: string | null;
  @Field(() => [DeckBridgeGPUDevice]) devices!: DeckBridgeGPUDevice[];
}

@ObjectType()
export class DeckBridgeGPUQueries {}

type HostSnapshot = Omit<DeckBridgeGPUSnapshot, 'available'>;
// Do not expose diagnostics or arbitrary extensions from a failed Core request.
function gpuError(code: unknown): GraphQLError {
  switch (code) {
    case 'CORE_UNAVAILABLE':
    case 'CORE_DRAINING':
    case 'GPU_SAMPLE_UNAVAILABLE':
      return new GraphQLError('GPU monitoring is temporarily unavailable', {
        extensions: { code },
      });
    case 'UNAUTHENTICATED':
      return new GraphQLError('Official authentication is required', {
        extensions: { code },
      });
    case 'NOT_FOUND':
      return new GraphQLError(
        'GPU monitoring requires a matching Bridge package',
        { extensions: { code: 'BRIDGE_UPDATE_REQUIRED' } },
      );
    default:
      return new GraphQLError('Invalid GPU snapshot', {
        extensions: { code: 'CORE_RESPONSE_INVALID' },
      });
  }
}

const statuses = new Set([
  'OK',
  'MISSING_TOOL',
  'DRIVER_UNAVAILABLE',
  'PASSTHROUGH',
  'UNSUPPORTED',
  'SLEEPING',
  'TIMEOUT',
  'ERROR',
]);
const textFields = new Set([
  'id',
  'vendor',
  'model',
  'driver',
  'pciAddress',
  'status',
  'performanceState',
  'throttleReason',
]);

async function readGPU(
  actor: string,
  signal: AbortSignal,
): Promise<HostSnapshot> {
  const sample = await callCore<HostSnapshot>(
    actor,
    '/gpu/status',
    undefined,
    3000,
    signal,
  ).catch((error: unknown) => {
    throw gpuError(
      error instanceof GraphQLError ? error.extensions.code : undefined,
    );
  });
  if (
    typeof sample?.collectedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      sample.collectedAt,
    ) ||
    !Number.isFinite(Date.parse(sample.collectedAt)) ||
    !Array.isArray(sample.devices)
  ) {
    throw gpuError(undefined);
  }
  const seen = new Set<string>();
  for (const device of sample.devices) {
    if (
      !device ||
      typeof device.id !== 'string' ||
      !device.id ||
      seen.has(device.id) ||
      typeof device.vendor !== 'string' ||
      typeof device.model !== 'string' ||
      typeof device.driver !== 'string' ||
      typeof device.pciAddress !== 'string' ||
      typeof device.integrated !== 'boolean' ||
      !statuses.has(device.status)
    ) {
      throw gpuError(undefined);
    }
    seen.add(device.id);
    // Reject malformed scalars before GraphQL can echo their values in a coercion error.
    for (const [field, value] of Object.entries(device)) {
      if (field === 'integrated') continue;
      if (
        textFields.has(field)
          ? typeof value !== 'string'
          : !Number.isFinite(value)
      )
        throw gpuError(undefined);
    }
    const count = device.processCount;
    if (
      count !== undefined &&
      (count === null ||
        !Number.isInteger(count) ||
        count < 0 ||
        count > 2147483647)
    )
      throw gpuError(undefined);
  }
  return { collectedAt: sample.collectedAt, devices: sample.devices };
}

const monitor = new MetricsMonitor<DeckBridgeGPUSnapshot>(readGPU, () => ({
  available: false,
  collectedAt: null,
  devices: [],
}));

@Resolver(() => DeckBridgeGPUQueries)
export class DeckBridgeGPUQueriesResolver {
  @ResolveField(() => DeckBridgeGPUSnapshot)
  @UsePermissions({ resource: Resource.INFO, action: AuthAction.READ_ANY })
  status(@Context() context: unknown) {
    return monitor.read(principal(context), { reuseLiveSample: true });
  }
}

@Resolver()
export class DeckBridgeGPUEventsResolver {
  @Subscription(() => DeckBridgeGPUSnapshot, {
    resolve: (frame: unknown) => frame,
  })
  @UsePermissions({ resource: Resource.INFO, action: AuthAction.READ_ANY })
  deckBridgeGPUMetrics(@Context() context: unknown) {
    return monitor.events(principal(context));
  }
}
