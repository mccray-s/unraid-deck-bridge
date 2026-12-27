import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { stageRuntimeInspector } from './helpers/lifecycle.mjs';
const runtimeRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), 'bridge-runtime-module-'),
);
const { inspectRuntime, inspectCore, waitForApi } = await import(
  pathToFileURL(stageRuntimeInspector(runtimeRoot))
);
test.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));

async function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-')),
  );
  fs.chmodSync(root, 0o700);
  const options = {
    procRoot: path.join(root, 'proc'),
    apiSocket: path.join(root, 'a.sock'),
    emhttpSocket: path.join(root, 'e.sock'),
    coreSocket: path.join(root, 'c.sock'),
    tokenPath: path.join(root, 'session'),
    ownerUid: process.getuid(),
    expectedVersion: '2026.10.29a',
    requestTimeoutMs: 80,
  };
  fs.mkdirSync(options.procRoot);
  const secret = 'a'.repeat(64);
  fs.writeFileSync(options.tokenPath, secret, { mode: 0o600 });
  const state = {
    loaded: true,
    version: '2026.10.29a',
    coreOnline: true,
    compatible: true,
    accepting: true,
    dockerAvailable: false,
    auth: true,
    infoError: false,
    schemaError: false,
    validationErrors: null,
    blocked: false,
    webStatus: 200,
    webPartial: false,
    oversized: false,
    queries: 0,
    webConnections: 0,
    webRequests: 0,
  };
  const record = (pid, exe, args, start = '100', environment = '') => {
    const base = path.join(options.procRoot, String(pid));
    fs.mkdirSync(base, { recursive: true });
    const fields = Array(52).fill('0');
    fields[0] = 'S';
    fields[1] = '1';
    fields[19] = start;
    fs.writeFileSync(
      path.join(base, 'stat'),
      `${pid} (fixture) ${fields.join(' ')}`,
    );
    fs.writeFileSync(path.join(base, 'cmdline'), `${args.join('\0')}\0`);
    fs.writeFileSync(path.join(base, 'environ'), environment);
    fs.rmSync(path.join(base, 'exe'), { force: true });
    fs.symlinkSync(exe, path.join(base, 'exe'));
  };
  record(11, '/usr/local/bin/node', [
    'node /usr/local/unraid-api/dist/main.js',
  ]);
  record(12, '/usr/libexec/unraid/emhttpd', ['/usr/libexec/unraid/emhttpd']);
  const sockets = new Set();
  const servers = [];
  async function serve(socket, handler) {
    const server = http.createServer(handler);
    server.on('connection', (connection) => {
      if (socket === options.emhttpSocket) state.webConnections++;
      sockets.add(connection);
      connection.on('close', () => sockets.delete(connection));
    });
    server.listen(socket);
    await once(server, 'listening');
    servers.push(server);
  }
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
  await serve(options.emhttpSocket, async (req, res) => {
    state.webRequests++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/logging.htm');
    let size = 0;
    for await (const chunk of req) size += chunk.length;
    assert.equal(size, 0);
    if (state.blocked) return;
    if (state.webPartial) {
      res.writeHead(200, { 'content-length': 16 });
      res.write('partial');
      res.socket.end();
      return;
    }
    res.writeHead(state.webStatus);
    res.end('fixture page');
  });
  await serve(options.apiSocket, async (req, res) => {
    state.queries++;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/graphql');
    assert.equal(req.headers['x-local-session'], secret);
    assert.equal(req.headers['x-api-key'], undefined);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { query } = JSON.parse(body);
    if (query.includes('__schema') || query.includes('__type(')) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({
          errors: [
            {
              message: 'GraphQL introspection is not allowed',
              extensions: { code: 'INTROSPECTION_DISABLED' },
            },
          ],
        }),
      );
    }
    res.setHeader('content-type', 'application/json');
    if (state.oversized) return res.end('x'.repeat(300000));
    if (
      !state.auth ||
      state.schemaError ||
      (state.infoError && query.includes('deckBridge'))
    )
      return res.end(
        JSON.stringify({
          errors: [
            {
              message: `${secret}: unrelated validation failure`,
              extensions: { code: 'FORBIDDEN' },
            },
          ],
        }),
      );
    if (query.includes('deckBridge') && state.validationErrors) {
      res.writeHead(400);
      return res.end(JSON.stringify({ errors: state.validationErrors }));
    }
    if (query.includes('deckBridge') && !state.loaded) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({
          errors: [
            {
              message: 'Cannot query field "deckBridge" on type "Query".',
              extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
            },
          ],
        }),
      );
    }
    const data = query.includes('deckBridge')
      ? {
          deckBridge: {
            info: {
              version: state.version,
              coreOnline: state.coreOnline,
              compatible: state.compatible,
            },
          },
        }
      : { me: { name: 'root' } };
    state.onQuery?.(query);
    res.end(JSON.stringify({ data }));
  });
  await serve(options.coreSocket, (req, res) => {
    assert.equal(req.url, '/info');
    assert.equal(req.headers['x-bridge-actor'], 'installer');
    res.end(
      JSON.stringify({
        version: state.version,
        accepting: state.accepting,
        dockerAvailable: state.dockerAvailable,
      }),
    );
  });
  return {
    options,
    state,
    record,
    root,
    secret,
    remove: (pid) =>
      fs.rmSync(path.join(options.procRoot, String(pid)), {
        recursive: true,
        force: true,
      }),
  };
}

test('loaded version is proven independently of Core or Docker availability', async (t) => {
  const f = await fixture(t);
  const current = await inspectRuntime(f.options);
  assert.equal(current.adapter, 'current');
  assert.equal(current.expectedVersion, '2026.10.29a');
  assert.equal(current.loadedVersion, '2026.10.29a');
  f.state.coreOnline = false;
  f.state.compatible = false;
  const offline = await inspectRuntime(f.options);
  assert.equal(offline.ready, true);
  assert.equal(offline.adapter, 'current');
  assert.equal(offline.coreOnline, false);
  assert.equal((await inspectCore(f.options)).healthy, true);
  f.state.accepting = false;
  assert.equal((await inspectCore(f.options)).healthy, false);
  f.state.version = '0.1.1';
  const legacy = await inspectRuntime(f.options);
  assert.equal(legacy.adapter, 'different');
  assert.equal(legacy.code, 'ADAPTER_DIFFERENT');
  assert.equal(legacy.loadedVersion, '0.1.1');
  assert.equal(legacy.expectedVersion, '2026.10.29a');
});

test('authenticated queries distinguish missing, old and current adapters with introspection disabled', async (t) => {
  const f = await fixture(t);
  f.state.loaded = false;
  assert.deepEqual(await inspectRuntime(f.options), {
    ready: true,
    identity: '11:100/12:100',
    expectedVersion: '2026.10.29a',
    adapter: 'missing',
    code: 'ADAPTER_MISSING',
  });
  f.state.loaded = true;
  f.state.version = '0.5.0';
  assert.equal((await inspectRuntime(f.options)).adapter, 'different');
  f.record(
    11,
    '/usr/local/bin/node',
    ['node', '/usr/local/unraid-api/dist/main.js'],
    '101',
  );
  f.state.version = '2026.10.29a';
  const after = await inspectRuntime(f.options);
  assert.equal(after.identity, '11:101/12:100');
  assert.equal(after.adapter, 'current');
});

test('auth, unrelated GraphQL errors, and network errors never prove absence', async (t) => {
  const f = await fixture(t);
  for (const property of ['auth', 'schemaError', 'infoError', 'oversized']) {
    const old = f.state[property];
    f.state[property] = property === 'auth' ? false : true;
    const result = await inspectRuntime(f.options);
    assert.equal(result.adapter, 'unknown');
    assert.equal(result.ready, false);
    assert.ok(!JSON.stringify(result).includes(f.secret));
    f.state[property] = old;
  }
  assert.equal(
    (
      await inspectRuntime({
        ...f.options,
        apiSocket: path.join(f.root, 'absent.sock'),
      })
    ).adapter,
    'unknown',
  );
});

test('validation and permission failures cannot masquerade as a missing Bridge field', async (t) => {
  const f = await fixture(t);
  const missing = {
    message: 'Cannot query field "deckBridge" on type "Query".',
    extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
  };
  for (const errors of [
    [{ ...missing, extensions: { code: 'FORBIDDEN' } }],
    [
      {
        ...missing,
        message: 'Cannot query field "info" on type "DeckBridgeQueries".',
      },
    ],
    [
      missing,
      { message: 'Permission denied', extensions: { code: 'FORBIDDEN' } },
    ],
    [{ message: missing.message }],
  ]) {
    f.state.validationErrors = errors;
    const result = await inspectRuntime(f.options);
    assert.equal(result.ready, false);
    assert.equal(result.adapter, 'unknown');
  }
  f.state.validationErrors = null;
  f.state.loaded = false;
  f.state.auth = false;
  assert.equal((await inspectRuntime(f.options)).adapter, 'unknown');
});

test('invalid expected metadata cannot authorize reload or health', async (t) => {
  const f = await fixture(t);
  for (const expectedVersion of [
    undefined,
    null,
    '',
    '01.6.0',
    '0.6',
    '0.6.0-beta',
    '0.6.0+build',
    '0.6.0\n',
    '0.6.0\r\n',
    6,
  ]) {
    const options = { ...f.options, expectedVersion };
    for (const loaded of [true, false]) {
      f.state.loaded = loaded;
      const result = await inspectRuntime(options);
      assert.equal(result.ready, false);
      assert.equal(result.adapter, 'unknown');
      assert.equal(result.code, 'METADATA_UNKNOWN');
      assert.equal(result.expectedVersion, undefined);
    }
    assert.equal((await inspectCore(options)).healthy, false);
  }
  assert.equal(f.state.queries, 0);
});

test('invalid loaded versions stay unknown and do not leak raw metadata', async (t) => {
  const f = await fixture(t);
  for (const version of [null, '0.6.0\n', `0.6.0-${f.secret}`]) {
    f.state.version = version;
    const result = await inspectRuntime(f.options);
    assert.equal(result.ready, false);
    assert.equal(result.adapter, 'unknown');
    assert.equal(result.loadedVersion, undefined);
    assert.ok(!JSON.stringify(result).includes(f.secret));
  }
});

test('HTTP200 GraphQL is insufficient while emhttp is blocked', async (t) => {
  const f = await fixture(t);
  f.state.blocked = true;
  const result = await inspectRuntime(f.options);
  assert.equal(result.ready, false);
  assert.equal(result.adapter, 'unknown');
  assert.equal(f.state.webConnections, 1);
  assert.equal(f.state.queries, 0);
});

test('runtime readiness requires a complete HTTP 200 emhttp response', async (t) => {
  const f = await fixture(t);
  for (const webStatus of [302, 404, 500]) {
    f.state.webStatus = webStatus;
    const result = await inspectRuntime(f.options);
    assert.equal(result.ready, false);
    assert.equal(result.code, 'EMHTTP_UNAVAILABLE');
  }
  f.state.webStatus = 200;
  f.state.webPartial = true;
  const interrupted = await inspectRuntime(f.options);
  assert.equal(interrupted.ready, false);
  assert.equal(interrupted.adapter, 'unknown');
  assert.equal(f.state.webRequests, 4);
  assert.equal(f.state.queries, 0);

  f.state.webPartial = false;
  assert.equal((await inspectRuntime(f.options)).ready, true);
  assert.equal(f.state.webRequests, 5);
  assert.equal(f.state.queries, 2);
});

test('exact boot and API control commands block readiness, substring lookalikes do not', async (t) => {
  const f = await fixture(t);
  for (const args of [
    ['bash', '/etc/rc.d/rc.local'],
    ['bash', '/boot/config/go'],
    ['bash', '/etc/rc.d/rc.unraid-api', 'start'],
    ['bash', '/etc/rc.d/rc.nginx', 'restart'],
  ]) {
    f.record(13, '/bin/bash', args);
    assert.equal((await inspectRuntime(f.options)).code, 'API_STARTING');
    f.remove(13);
  }
  for (const operation of ['start', 'stop', 'restart']) {
    f.record(13, '/usr/local/bin/node (deleted)', [
      'node',
      '/usr/local/sbin/unraid-api',
      operation,
    ]);
    assert.equal((await inspectRuntime(f.options)).code, 'API_STARTING');
    f.remove(13);
    f.record(13, '/usr/local/bin/node', [
      'node',
      '/usr/local/unraid-api/dist/cli.js',
      operation,
    ]);
    assert.equal((await inspectRuntime(f.options)).ready, false);
    f.remove(13);
  }
  f.record(13, '/bin/bash', ['bash', '/tmp/lookalike-rc.local', 'start']);
  assert.equal((await inspectRuntime(f.options)).ready, true);
  f.record(11, '/bin/bash', ['node /usr/local/unraid-api/dist/main.js']);
  assert.equal((await inspectRuntime(f.options)).ready, false);
});

test('local session override is private, no-follow, bounded and never exposed', async (t) => {
  const f = await fixture(t);
  const alternate = path.join(f.root, 'alternate');
  fs.renameSync(f.options.tokenPath, alternate);
  f.record(
    11,
    '/usr/local/bin/node',
    ['node /usr/local/unraid-api/dist/main.js'],
    '100',
    `OTHER_SECRET=not-for-output\0PATHS_LOCAL_SESSION_FILE=${alternate}\0`,
  );
  assert.equal((await inspectRuntime(f.options)).adapter, 'current');
  fs.chmodSync(alternate, 0o644);
  assert.equal((await inspectRuntime(f.options)).adapter, 'unknown');
  fs.chmodSync(alternate, 0o600);
  fs.renameSync(alternate, `${alternate}.real`);
  fs.symlinkSync(`${alternate}.real`, alternate);
  const result = await inspectRuntime(f.options);
  assert.equal(result.ready, false);
  assert.ok(!JSON.stringify(result).includes('not-for-output'));
  assert.ok(!JSON.stringify(result).includes(f.secret));
});

test('a process replaced during an authenticated request invalidates proof', async (t) => {
  const f = await fixture(t);
  f.state.onQuery = () =>
    f.record(
      11,
      '/usr/local/bin/node',
      ['node /usr/local/unraid-api/dist/main.js'],
      '200',
    );
  assert.equal((await inspectRuntime(f.options)).code, 'API_PROCESS_CHANGED');
});

test('PID reuse between stat and executable observation cannot establish ownership', async (t) => {
  const f = await fixture(t);
  const readlink = fs.readlinkSync;
  let replaced = false;
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    const result = readlink(file, ...args);
    if (!replaced && file === path.join(f.options.procRoot, '11/exe')) {
      replaced = true;
      f.record(
        11,
        '/usr/local/bin/node',
        ['node /usr/local/unraid-api/dist/main.js'],
        '999',
      );
    }
    return result;
  });
  const result = await inspectRuntime(f.options);
  assert.equal(result.ready, false);
  assert.equal(result.code, 'PROCESS_UNKNOWN');
  assert.equal(f.state.queries, 0);
});

test('foreign process ownership cannot establish API identity', async (t) => {
  const f = await fixture(t);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const stat = lstat(file, ...args);
    return file === path.join(f.options.procRoot, '11')
      ? { ...stat, uid: process.getuid() + 1, isDirectory: () => true }
      : stat;
  });
  assert.equal((await inspectRuntime(f.options)).code, 'PROCESS_UNKNOWN');
  assert.equal(f.state.queries, 0);
});

test('canonical rc aliases require the root-owned host alias and keep go boot blocked', async (t) => {
  const f = await fixture(t);
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) =>
    file === '/etc/rc.d'
      ? { uid: 0, isSymbolicLink: () => true }
      : lstat(file, ...args),
  );
  t.mock.method(fs, 'realpathSync', (file, ...args) =>
    file === '/etc/rc.d' ? '/usr/local/etc/rc.d' : realpath(file, ...args),
  );
  for (const [script, ...args] of [
    ['rc.local'],
    ['rc.unraid-api', 'start'],
    ['rc.nginx', 'restart'],
  ]) {
    f.record(13, '/bin/bash', [
      'bash',
      `/usr/local/etc/rc.d/${script}`,
      ...args,
    ]);
    f.record(14, '/bin/bash', ['bash', '/var/tmp/go']);
    assert.equal((await inspectRuntime(f.options)).code, 'API_STARTING');
  }
  f.remove(13);
  assert.equal((await inspectRuntime(f.options)).ready, true);
  f.record(13, '/bin/bash', ['bash', '/usr/local/etc/rc.d/rc.local-lookalike']);
  assert.equal((await inspectRuntime(f.options)).ready, true);
});

test('wait enforces initial delay, identity stability and transient readiness reset', async (t) => {
  const f = await fixture(t);
  const started = Date.now();
  let waits = 0;
  const result = await waitForApi({
    ...f.options,
    initialDelayMs: 25,
    intervalMs: 2,
    stableSamples: 3,
    timeoutMs: 2000,
    onWait: () => {
      waits++;
      if (waits === 1)
        f.record(
          11,
          '/usr/local/bin/node',
          ['node /usr/local/unraid-api/dist/main.js'],
          '201',
        );
      if (waits === 2) f.state.auth = false;
      if (waits === 3) f.state.auth = true;
    },
  });
  assert.ok(Date.now() - started >= 25);
  assert.ok(waits >= 5);
  assert.equal(result.identity, '11:201/12:100');
});

test('cancel and timeout are read-only and never resurrect removed state', async (t) => {
  const f = await fixture(t);
  let valid = true;
  await assert.rejects(
    waitForApi({
      ...f.options,
      valid: () => valid,
      initialDelayMs: 0,
      intervalMs: 1,
      stableSamples: 3,
      timeoutMs: 1000,
      onWait: () => {
        valid = false;
        fs.rmSync(f.options.procRoot, { recursive: true });
      },
    }),
    { code: 'JOB_CANCELLED' },
  );
  assert.equal(fs.existsSync(f.options.procRoot), false);
  await assert.rejects(
    waitForApi({
      ...f.options,
      initialDelayMs: 0,
      intervalMs: 1,
      timeoutMs: 15,
    }),
    { code: 'API_STARTUP_TIMEOUT' },
  );
  assert.equal(fs.existsSync(f.options.procRoot), false);
});

test('initial delay cancellation is prompt and never recreates removed state', async (t) => {
  const f = await fixture(t);
  let valid = true;
  const started = Date.now();
  const timer = setTimeout(() => {
    valid = false;
    fs.rmSync(f.options.procRoot, { recursive: true });
  }, 20);
  t.after(() => clearTimeout(timer));
  await assert.rejects(
    waitForApi({
      ...f.options,
      valid: () => valid,
      initialDelayMs: 10000,
      timeoutMs: 30000,
    }),
    { code: 'JOB_CANCELLED' },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(f.state.queries, 0);
  assert.equal(fs.existsSync(f.options.procRoot), false);
});

test('info authorization failure never satisfies the stable startup gate', async (t) => {
  const f = await fixture(t);
  f.state.infoError = true;
  await assert.rejects(
    waitForApi({
      ...f.options,
      initialDelayMs: 0,
      intervalMs: 1,
      stableSamples: 1,
      timeoutMs: 80,
    }),
    { code: 'API_STARTUP_TIMEOUT' },
  );
  f.state.infoError = false;
  f.state.coreOnline = false;
  const result = await waitForApi({
    ...f.options,
    initialDelayMs: 0,
    stableSamples: 1,
    timeoutMs: 1000,
  });
  assert.equal(result.adapter, 'current');
  assert.equal(result.coreOnline, false);
});

test('initial pause is bounded by the total startup deadline', async (t) => {
  const f = await fixture(t);
  const started = Date.now();
  await assert.rejects(
    waitForApi({
      ...f.options,
      initialDelayMs: 10000,
      timeoutMs: 30,
    }),
    { code: 'API_STARTUP_TIMEOUT' },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(f.state.queries, 0);
});

async function cliFixture(t) {
  const f = await fixture(t);
  let source = fs.readFileSync(
    new URL('../packaging/api-runtime.mjs', import.meta.url),
    'utf8',
  );
  for (const key of [
    'procRoot',
    'apiSocket',
    'emhttpSocket',
    'coreSocket',
    'tokenPath',
  ])
    source = source.replace(
      new RegExp(`${key}: '[^']+'`),
      `${key}: ${JSON.stringify(f.options[key])}`,
    );
  source = source.replace('ownerUid: 0', `ownerUid: ${process.getuid()}`);
  const module = path.join(f.root, 'api-runtime.mjs');
  fs.writeFileSync(module, source);
  const entry = path.join(f.root, 'current.mjs');
  fs.symlinkSync(module, entry);
  const log = path.join(f.root, 'decisions.jsonl');
  fs.writeFileSync(
    path.join(f.root, 'lifecycle-log.mjs'),
    `
    import fs from 'node:fs';
    export function logLifecycle(event, details) {
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({event, ...details}) + '\\n');
      return true;
    }
  `,
  );
  fs.mkdirSync(path.join(f.root, 'adapter'));
  fs.writeFileSync(
    path.join(f.root, 'adapter/release.json'),
    JSON.stringify({ version: '2026.10.29a' }),
  );
  fs.copyFileSync(
    new URL('../api-extension/release-version.mjs', import.meta.url),
    path.join(f.root, 'adapter/release-version.mjs'),
  );
  const run = async (command) => {
    const child = spawn(process.execPath, [entry, command], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    const [code] = await once(child, 'close');
    assert.ok(!output.includes(f.secret));
    return { code, output };
  };
  return { ...f, run, log };
}

test('CLI observes loaded, different, missing and unknown without an emhttp connection', async (t) => {
  const f = await cliFixture(t);
  f.state.blocked = true;
  assert.deepEqual(await f.run('observe-loaded'), { code: 0, output: '' });
  f.state.version = '0.1.1';
  assert.deepEqual(await f.run('observe-loaded'), { code: 10, output: '' });
  f.state.loaded = false;
  assert.deepEqual(await f.run('observe-loaded'), { code: 10, output: '' });
  f.state.auth = false;
  assert.deepEqual(await f.run('observe-loaded'), { code: 75, output: '' });
  f.state.auth = true;
  f.state.loaded = true;
  f.state.version = '2026.10.29a';
  f.state.onQuery = () =>
    f.record(
      11,
      '/usr/local/bin/node',
      ['node /usr/local/unraid-api/dist/main.js'],
      '101',
    );
  assert.deepEqual(await f.run('observe-loaded'), { code: 75, output: '' });
  assert.equal(f.state.webConnections, 0);
  assert.equal(fs.existsSync(f.log), false);
});

test('CLI exit codes preserve reload decisions and health requirements', async (t) => {
  const f = await cliFixture(t);
  const { run, log } = f;
  assert.equal((await run('core')).code, 0);
  assert.equal((await run('loaded')).code, 0);
  assert.equal((await run('health')).code, 0);
  f.state.coreOnline = false;
  assert.equal((await run('loaded')).code, 0);
  assert.equal((await run('health')).code, 75);
  f.state.loaded = false;
  assert.equal((await run('ready')).code, 0);
  assert.equal((await run('loaded')).code, 10);
  f.state.loaded = true;
  f.state.version = '0.1.1';
  assert.equal((await run('loaded')).code, 10);
  f.state.auth = false;
  assert.equal((await run('loaded')).code, 75);
  assert.equal(fs.existsSync(log), false);
  assert.equal((await run('decision')).code, 75);
  let entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, 'api-detected');
  assert.equal(entries[0].code, 'API_AUTH_UNKNOWN');
  f.state.auth = true;
  assert.equal((await run('decision')).code, 10);
  f.state.version = '2026.10.29a';
  assert.equal((await run('decision')).code, 0);
  f.state.loaded = false;
  assert.equal((await run('decision')).code, 10);
  entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 4);
  assert.equal(entries[1].expectedVersion, '2026.10.29a');
  assert.equal(entries[1].loadedVersion, '0.1.1');
  assert.equal(entries[2].identity, '11:100/12:100');
  assert.ok(!fs.readFileSync(log, 'utf8').includes(f.secret));
  f.state.auth = false;
  const observed = await run('inspect');
  assert.equal(JSON.parse(observed.output).adapter, 'unknown');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 4);
  f.state.auth = true;
  f.state.loaded = false;
  for (const metadata of [{}, { version: null }, { version: '0.6.0\n' }]) {
    fs.writeFileSync(
      path.join(f.root, 'adapter/release.json'),
      JSON.stringify(metadata),
    );
    assert.equal((await run('loaded')).code, 75);
    assert.equal((await run('health')).code, 75);
    assert.equal(
      JSON.parse((await run('inspect')).output).code,
      'METADATA_UNKNOWN',
    );
  }
  fs.writeFileSync(
    path.join(f.root, 'adapter/release.json'),
    JSON.stringify({ version: '2026.10.29a' }),
  );
  fs.writeFileSync(
    path.join(f.root, 'lifecycle-log.mjs'),
    `
    export function logLifecycle() { throw new Error(${JSON.stringify(f.secret)}); }
  `,
  );
  const unavailableLog = await run('decision');
  assert.equal(unavailableLog.code, 10);
  assert.equal(unavailableLog.output, 'lifecycle-log: LOG_WRITE_FAILED\n');
  f.state.loaded = true;
  assert.equal((await run('decision')).code, 0);
  f.state.auth = false;
  assert.equal((await run('decision')).code, 75);
  f.state.auth = true;
  f.state.webStatus = 404;
  const { queries, webRequests } = f.state;
  for (const command of ['ready', 'loaded', 'decision', 'health'])
    assert.equal((await run(command)).code, 75);
  assert.equal(f.state.queries, queries);
  assert.equal(f.state.webRequests, webRequests + 4);
});
