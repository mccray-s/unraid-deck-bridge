import test from 'node:test';
import assert from 'node:assert/strict';
import bridgePackage from '../dist/release.json' with { type: 'json' };
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import {
  GraphQLSchemaBuilderModule,
  GraphQLSchemaFactory,
  GqlExecutionContext,
} from '@nestjs/graphql';
import { AuthZGuard } from 'nest-authz';
import { graphql, parse, subscribe } from 'graphql';
import {
  DeckBridgeGPUQueriesResolver,
  DeckBridgeGPUEventsResolver,
} from '../dist/gpu.js';
import * as api from '../dist/index.js';
import { compatibilityMatrix } from '../dist/check-host.js';

const user = (resource) => ({
  id: 'host-reader',
  resource,
  action: 'READ_ANY',
});

function hostFixture(t, version, apiVersion = '5.0.0') {
  const dependencies = Object.fromEntries(
    Object.entries(compatibilityMatrix.minimumDependencies).map(
      ([name, value]) => {
        const parts = value.split('.').map(Number);
        parts[2] += 1;
        return [name, parts.join('.')];
      },
    ),
  );
  const files = new Map([
    ['/etc/unraid-version', `version="${version}"\n`],
    [
      '/usr/local/unraid-api/package.json',
      JSON.stringify({ version: apiVersion }),
    ],
    ...Object.entries(dependencies).map(([name, value]) => [
      `/usr/local/unraid-api/node_modules/${name}/package.json`,
      JSON.stringify({ version: value }),
    ]),
  ]);
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { ...arch, value: 'x64' });
  t.after(() => Object.defineProperty(process, 'arch', arch));
  const exists = fs.existsSync.bind(fs),
    read = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'existsSync', (file) => files.has(file) || exists(file));
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!files.has(file)) return read(file, ...args);
    return files.get(file);
  });
}
async function execution(
  t,
  {
    coreVersion = bridgePackage.version,
    dockerAvailable = true,
    gpuResponse,
  } = {},
) {
  const app = await NestFactory.createApplicationContext(
    GraphQLSchemaBuilderModule,
    { logger: false },
  );
  t.after(() => app.close());
  const schema = await app.get(GraphQLSchemaFactory).create(api.resolvers);
  const service = new api.DeckBridgeService();
  const namespaceGuard = new api.DeckBridgeNamespaceGuard();
  const permissionGuard = new AuthZGuard(
    new Reflector(),
    {
      enforce: async (subject, resource, action) =>
        subject?.resource === resource && subject?.action === action,
    },
    {
      enablePossession: false,
      userFromContext: (ctx) =>
        GqlExecutionContext.create(ctx).getContext().req.user,
      resourceFromContext: (_ctx, permission) => permission.resource,
    },
  );
  // SchemaBuilder generates types without executable Nest handlers. Bind the real
  // resolver instances and run their declared guards at the GraphQL field boundary.
  const bindings = new Map([
    [
      'DeckBridgeQueries.gpu',
      [new api.DeckBridgeQueriesResolver(service), 'gpu', () => []],
    ],
    [
      'DeckBridgeGPUQueries.status',
      [new DeckBridgeGPUQueriesResolver(), 'status', (_args, ctx) => [ctx]],
    ],
    [
      'Subscription.deckBridgeGPUMetrics',
      [
        new DeckBridgeGPUEventsResolver(),
        'deckBridgeGPUMetrics',
        (_args, ctx) => [ctx],
      ],
    ],
    ['Query.deckBridge', [new api.DeckBridgeRootResolver(), 'query', () => []]],
    [
      'DeckBridgeQueries.docker',
      [new api.DeckBridgeQueriesResolver(service), 'docker', () => []],
    ],
    [
      'DeckBridgeDockerQueries.hostPaths',
      [
        new api.DeckBridgeDockerQueriesResolver(service),
        'hostPaths',
        (args, ctx) => [args.path, args.kind, args.first, args.after, ctx],
      ],
    ],
    [
      'DeckBridgeQueries.info',
      [
        new api.DeckBridgeQueriesResolver(service),
        'info',
        (_args, ctx) => [ctx],
      ],
    ],
    [
      'Mutation.deckBridge',
      [new api.DeckBridgeRootResolver(), 'mutation', () => []],
    ],
    ...['system', 'plugins', 'array', 'docker'].map((name) => [
      `DeckBridgeMutations.${name}`,
      [new api.DeckBridgeMutationsResolver(), name, () => []],
    ]),
    [
      'DeckBridgeSystemMutations.prepare',
      [
        new api.DeckBridgeSystemMutationsResolver(),
        'prepare',
        (args, ctx) => [args.input, ctx],
      ],
    ],
    ...['shutdown', 'reboot'].map((name) => [
      `DeckBridgeSystemMutations.${name}`,
      [
        new api.DeckBridgeSystemMutationsResolver(),
        name,
        (args, ctx) => [args.input, ctx],
      ],
    ]),
    [
      'DeckBridgePluginMutations.prepareUninstall',
      [
        new api.DeckBridgePluginMutationsResolver(),
        'prepareUninstall',
        (args, ctx) => [args.pluginId, ctx],
      ],
    ],
    [
      'DeckBridgePluginMutations.uninstall',
      [
        new api.DeckBridgePluginMutationsResolver(),
        'uninstall',
        (args, ctx) => [args.input, ctx],
      ],
    ],
    ...[
      'prepare',
      'start',
      'stop',
      'prepareParity',
      'startParity',
      'pauseParity',
      'resumeParity',
      'cancelParity',
    ].map((name) => [
      `DeckBridgeArrayMutations.${name}`,
      [
        new api.DeckBridgeArrayMutationsResolver(),
        name,
        (args, ctx) => [args.input, ctx],
      ],
    ]),
    [
      'DeckBridgeDockerMutations.importTemplate',
      [
        new api.DeckBridgeDockerMutationsResolver(service),
        'importTemplate',
        (args, ctx) => [args.input, ctx],
      ],
    ],
    [
      'DeckBridgeDockerMutations.prepareInstall',
      [
        new api.DeckBridgeDockerMutationsResolver(service),
        'prepareInstall',
        (args, ctx) => [args.input, ctx],
      ],
    ],
    [
      'DeckBridgeDockerMutations.prepareEdit',
      [
        new api.DeckBridgeDockerMutationsResolver(service),
        'prepareEdit',
        (args, ctx) => [
          args.containerId,
          args.input,
          args.updateImage,
          args.adoptTemplate,
          ctx,
        ],
      ],
    ],
    ...['install', 'edit', 'restart'].map((name) => [
      `DeckBridgeDockerMutations.${name}`,
      [
        new api.DeckBridgeDockerMutationsResolver(service),
        name,
        (args, ctx) => [args.input, ctx],
      ],
    ]),
  ]);
  for (const [field, [instance, name, parameters]] of bindings) {
    const [typeName, fieldName] = field.split('.');
    const target = schema.getType(typeName).getFields()[fieldName];
    if (typeName === 'Subscription') target.resolve = (frame) => frame;
    target[typeName === 'Subscription' ? 'subscribe' : 'resolve'] = async (
      source,
      args,
      ctx,
      info,
    ) => {
      const handler = instance[name];
      const executionContext = {
        getType: () => 'graphql',
        getHandler: () => handler,
        getClass: () => instance.constructor,
        getArgs: () => [source, args, ctx, info],
      };
      for (const Guard of Reflect.getMetadata('__guards__', handler) ?? []) {
        assert.equal(Guard, api.DeckBridgeNamespaceGuard);
        namespaceGuard.canActivate(executionContext);
      }
      if (Reflect.getMetadata('__PERMISSIONS__', handler)) {
        if (!(await permissionGuard.canActivate(executionContext)))
          throw new ForbiddenException();
      }
      return handler.apply(instance, parameters(args, ctx));
    };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-host-'));
  const socket = path.join(dir, 'core.sock'),
    requests = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      actor: req.headers['x-bridge-actor'],
    });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/gpu/status' && gpuResponse) return gpuResponse(res);
    if (req.url === '/info')
      res.end(
        JSON.stringify({
          version: coreVersion,
          accepting: true,
          dockerAvailable,
          capabilities: [
            'operations.events',
            'system.read',
            'plugins.read',
            'array.read',
            'system.preview',
            'system.execute',
            'plugins.preview',
            'plugins.execute',
            'plugins.uninstall',
            'array.preview',
            'array.execute',
            'docker.install',
            'docker.restart',
            'docker.read',
          ],
        }),
      );
    else if (req.url.startsWith('/docker/host-paths?')) {
      const { searchParams } = new URL(req.url, 'http://localhost');
      res.end(
        JSON.stringify({
          path: searchParams.get('path') ?? '/mnt/user/appdata',
          parentPath: '/mnt/user',
          entries: [],
          nextCursor: null,
        }),
      );
    } else if (
      req.url === '/system/preview' ||
      req.url === '/system/submit/reboot' ||
      req.url === '/docker/submit/restart'
    )
      res.end(JSON.stringify({ id: 'accepted-operation' }));
    else {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          error: { code: 'NOT_FOUND', message: 'Endpoint not found' },
        }),
      );
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = http.request.bind(http);
  t.mock.method(http, 'request', (options) =>
    request({ ...options, socketPath: socket }),
  );
  return {
    requests,
    stream: (source, subject) =>
      subscribe({
        schema,
        document: parse(source),
        contextValue: { req: { user: subject } },
      }),
    run: (source, subject, variableValues) =>
      graphql({
        schema,
        source,
        variableValues,
        contextValue: { req: { user: subject } },
      }),
  };
}

const submit =
  'input:{planId:"plan-fixture",containerId:"server:container",requestId:"request-fixture"}';
const config =
  'input:{name:"fixture",image:"alpine:3",network:"bridge",privileged:false,start:false,autoStart:false,ports:[],mounts:[],environment:[],labels:[]}';
const mutationCases = [
  ['system', 'prepare(input:{action:"REBOOT"})', 'OS', 'UPDATE_ANY'],
  ['system', `shutdown(${submit})`, 'OS', 'UPDATE_ANY'],
  ['system', `reboot(${submit})`, 'OS', 'UPDATE_ANY'],
  ['plugins', 'prepareUninstall(pluginId:"fixture")', 'CONFIG', 'DELETE_ANY'],
  ['plugins', `uninstall(${submit})`, 'CONFIG', 'DELETE_ANY'],
  ['array', 'prepare(input:{action:"START"})', 'ARRAY', 'UPDATE_ANY'],
  ['array', `start(${submit})`, 'ARRAY', 'UPDATE_ANY'],
  ['array', `stop(${submit})`, 'ARRAY', 'UPDATE_ANY'],
  [
    'array',
    'prepareParity(input:{action:START,correct:false})',
    'ARRAY',
    'UPDATE_ANY',
  ],
  ...['startParity', 'pauseParity', 'resumeParity', 'cancelParity'].map(
    (name) => ['array', `${name}(${submit})`, 'ARRAY', 'UPDATE_ANY'],
  ),
  [
    'docker',
    'importTemplate(input:{source:XML,xml:"<Container/>"})',
    'DOCKER',
    'CREATE_ANY',
  ],
  ['docker', `prepareInstall(${config})`, 'DOCKER', 'CREATE_ANY'],
  [
    'docker',
    `prepareEdit(containerId:"server:container",${config})`,
    'DOCKER',
    'UPDATE_ANY',
  ],
  ['docker', `install(${submit})`, 'DOCKER', 'CREATE_ANY'],
  ['docker', `edit(${submit})`, 'DOCKER', 'UPDATE_ANY'],
  ['docker', `restart(${submit})`, 'DOCKER', 'UPDATE_ANY'],
];
const mutation = (domain, field) =>
  `mutation { deckBridge { ${domain} { ${field} { id } } } }`;

test('host path queries enforce Docker create permission before Core I/O', async (t) => {
  const { run, requests } = await execution(t);
  const query =
    'query($path: String) { deckBridge { docker { hostPaths(path: $path) { path entries { kind } } } } }';
  const path = '/mnt/共享 +&';
  const anonymous = await run(query, undefined, { path });
  assert.equal(anonymous.errors?.[0]?.extensions.code, 'UNAUTHENTICATED');
  for (const subject of [user('DOCKER'), user('SHARE'), user('OS')]) {
    const denied = await run(query, subject, { path });
    assert.match(denied.errors?.[0]?.message ?? '', /forbidden/i);
  }
  assert.deepEqual(requests, []);
  const allowed = await run(
    query,
    { id: 'docker-creator', resource: 'DOCKER', action: 'CREATE_ANY' },
    { path },
  );
  assert.equal(allowed.errors, undefined);
  assert.equal(allowed.data.deckBridge.docker.hostPaths.path, path);
  assert.deepEqual(requests, [
    {
      method: 'GET',
      url:
        '/docker/host-paths?' +
        new URLSearchParams({ kind: 'DIRECTORIES', first: '100', path }),
      actor: 'docker-creator',
    },
  ]);
});

test(
  'newer stable hosts preserve mutation authorization before Unix Core IO',
  { concurrency: false },
  async (t) => {
    for (const version of ['7.3.4', '8.0.0'])
      await t.test(version, { concurrency: false }, async (t) => {
        hostFixture(t, version);
        const { run, requests } = await execution(t);
        for (const [domain, field] of mutationCases) {
          const query = mutation(domain, field);
          const anonymous = await run(query, undefined);
          assert.equal(anonymous.errors?.length, 1);
          assert.equal(anonymous.errors[0].extensions.code, 'UNAUTHENTICATED');
          const denied = await run(query, user('ME'));
          assert.match(denied.errors?.[0]?.message ?? '', /forbidden/i);
        }
        assert.deepEqual(requests, []);
      });
  },
);

test(
  'newer OS and API forward exactly the capabilities declared by Core',
  { concurrency: false },
  async (t) => {
    hostFixture(t, '7.3.4');
    const { run, requests } = await execution(t);
    const result = await run(
      '{ deckBridge { info { capabilities compatibility } } }',
      user('ME'),
    );
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data.deckBridge.info.capabilities, [
      'operations.events',
      'system.read',
      'plugins.read',
      'array.read',
      'system.preview',
      'system.execute',
      'plugins.preview',
      'plugins.execute',
      'plugins.uninstall',
      'array.preview',
      'array.execute',
      'docker.install',
      'docker.restart',
      'docker.read',
    ]);
    assert.equal(
      result.data.deckBridge.info.compatibility.hostWriteSupported,
      true,
    );
    assert.equal(
      result.data.deckBridge.info.compatibility.dockerWriteSupported,
      true,
    );
    assert.deepEqual(requests, [
      { method: 'GET', url: '/info', actor: 'host-reader' },
    ]);
  },
);

test(
  'newer stable OS and API retain supported host and Docker writes',
  { concurrency: false },
  async (t) => {
    hostFixture(t, '8.0.0');
    const { run, requests } = await execution(t);
    for (const [domain, field, resource] of [
      ['system', 'prepare(input:{action:"REBOOT"})', 'OS'],
      ['system', `reboot(${submit})`, 'OS'],
      ['docker', `restart(${submit})`, 'DOCKER'],
    ]) {
      const result = await run(mutation(domain, field), {
        id: 'authorized-writer',
        resource,
        action: 'UPDATE_ANY',
      });
      assert.equal(result.errors, undefined);
      assert.equal(
        result.data.deckBridge[domain][field.split('(')[0]].id,
        'accepted-operation',
      );
    }
    const unavailable = await run(mutation('docker', `install(${submit})`), {
      id: 'authorized-writer',
      resource: 'DOCKER',
      action: 'CREATE_ANY',
    });
    assert.equal(unavailable.errors?.[0]?.extensions.code, 'NOT_FOUND');
    assert.deepEqual(
      requests.map(({ url }) => url),
      [
        '/info',
        '/system/preview',
        '/info',
        '/system/submit/reboot',
        '/info',
        '/docker/submit/restart',
        '/info',
        '/docker/submit/install',
      ],
    );
  },
);

for (const [coreState, expected] of [
  [{ dockerAvailable: false }, 'DOCKER_UNAVAILABLE'],
  [{ coreVersion: '0.0.0' }, 'CORE_VERSION_MISMATCH'],
])
  test(
    `newer hosts still reject Docker writes for ${expected}`,
    { concurrency: false },
    async (t) => {
      hostFixture(t, '7.3.4');
      const { run, requests } = await execution(t, coreState);
      const result = await run(mutation('docker', `restart(${submit})`), {
        id: 'authorized-writer',
        resource: 'DOCKER',
        action: 'UPDATE_ANY',
      });
      assert.equal(result.errors?.[0]?.extensions.code, expected);
      assert.deepEqual(
        requests.map(({ url }) => url),
        ['/info'],
      );
    },
  );

const gpuDevice = {
  id: 'one',
  vendor: 'Intel',
  driver: 'i915',
  model: 'Integrated graphics',
  pciAddress: '0000:00:02.0',
  integrated: true,
  status: 'OK',
  renderPercent: 0,
  processCount: 0,
};
const gpuQuery =
  '{deckBridge {gpu {status {available collectedAt devices {id status renderPercent powerW processCount}}}}}';
const gpuStream =
  'subscription {deckBridgeGPUMetrics {available collectedAt devices {id status renderPercent powerW processCount}}}';

test(
  'GPU guards run before local I/O; only authorized readers share a live sample',
  { timeout: 8000 },
  async (t) => {
    const snapshot = {
      collectedAt: '2026-01-01T00:00:00.123456789Z',
      devices: [gpuDevice],
    };
    const { requests, run, stream } = await execution(t, {
      dockerAvailable: false,
      gpuResponse: (res) => res.end(JSON.stringify(snapshot)),
    });
    const reader = user('INFO');
    const viewer = await stream(gpuStream, reader);
    const second = await stream(gpuStream, { ...reader, id: 'other-reader' });
    try {
      for (const identity of [
        undefined,
        user('NETWORK'),
        user('DOCKER'),
        { ...reader, action: 'UPDATE_ANY' },
      ]) {
        assert.ok((await run(gpuQuery, identity)).errors?.length);
        assert.ok((await stream(gpuStream, identity)).errors?.length);
      }
      assert.deepEqual(requests, []);
      const [a, b] = await Promise.all([viewer.next(), second.next()]);
      assert.equal(a.value.data.deckBridgeGPUMetrics.available, true);
      assert.deepEqual(
        { ...a.value.data.deckBridgeGPUMetrics.devices[0] },
        {
          id: 'one',
          status: 'OK',
          renderPercent: 0,
          powerW: null,
          processCount: 0,
        },
      );
      assert.deepEqual(a.value, b.value);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, '/gpu/status');
      assert.equal(requests[0].actor, reader.id);
      assert.ok((await run(gpuQuery, user('NETWORK'))).errors?.length);
      assert.equal(
        (await run(gpuQuery, reader)).data.deckBridge.gpu.status.collectedAt,
        snapshot.collectedAt,
      );
      assert.equal(
        requests.length,
        1,
        'a warm monitor should not spin up another GPU collection',
      );
    } finally {
      await Promise.all([viewer.return(), second.return()]);
    }
    const afterClose = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 2150));
    assert.equal(requests.length, afterClose);
    assert.equal(
      (await run(gpuQuery, reader)).data.deckBridge.gpu.status.available,
      true,
    );
    assert.equal(requests.length, afterClose + 1);
  },
);

test('GPU errors never forward private diagnostics to the GraphQL caller', async (t) => {
  const { run } = await execution(t, {
    gpuResponse: (res) => {
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          error: {
            code: 'GPU_SAMPLE_UNAVAILABLE',
            message: 'private diagnostic fixture',
          },
        }),
      );
    },
  });
  const result = await run(gpuQuery, user('INFO'));
  assert.equal(result.errors[0].extensions.code, 'GPU_SAMPLE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic fixture/);
});

test('malformed GPU snapshots fail closed for queries and subscriptions', async (t) => {
  let snapshot;
  const { run, stream } = await execution(t, {
    gpuResponse: (res) => res.end(JSON.stringify(snapshot)),
  });
  const collectedAt = '2026-01-01T00:00:00Z';
  for (snapshot of [
    { devices: [] },
    { collectedAt: '0', devices: [] },
    { collectedAt, devices: [gpuDevice, gpuDevice] },
    { collectedAt, devices: [{ ...gpuDevice, status: 'INVALID' }] },
    { collectedAt, devices: [{ ...gpuDevice, processCount: 2 ** 31 }] },
    {
      collectedAt,
      devices: [{ ...gpuDevice, powerW: 'private diagnostic fixture' }],
    },
  ]) {
    const result = await run(gpuQuery, user('INFO'));
    assert.equal(result.errors?.[0]?.extensions.code, 'CORE_RESPONSE_INVALID');
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic fixture/);
  }
  const events = await stream(gpuStream, user('INFO'));
  try {
    const next = await events.next();
    assert.equal(next.value.data.deckBridgeGPUMetrics.available, false);
    assert.deepEqual(next.value.data.deckBridgeGPUMetrics.devices, []);
  } finally {
    await events.return();
  }
});
