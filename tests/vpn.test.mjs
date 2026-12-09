import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { callCore, SOCKET } from '../dist/core-client.js';
import { VPNMonitor } from '../dist/vpn.js';

test('VPN viewers share a single acquisition and releasing them stops scheduled reads', async () => {
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const snapshot = { collectedAt: '2026-12-09T00:00:00Z', tunnels: [] };
  const monitor = new VPNMonitor(async () => {
    reads++;
    await gate;
    return snapshot;
  }, 50);
  const first = monitor.events('first');
  const second = monitor.events('second');
  const result = Promise.all([
    first.next(),
    second.next(),
    monitor.read('query'),
  ]);
  release();
  const [a, b, query] = await result;
  assert.equal(reads, 1);
  assert.deepEqual(a.value, { ...snapshot, available: true });
  assert.deepEqual(b.value, a.value);
  assert.deepEqual(query, a.value);
  await Promise.all([first.return(), second.return()]);
  await delay(75);
  assert.equal(reads, 1);
});

test('VPN stream recovers after a failed sample without exposing the error', async () => {
  const snapshot = { collectedAt: '2026-12-09T00:00:00Z', tunnels: [] };
  let attempts = 0;
  const monitor = new VPNMonitor(async () => {
    if (++attempts === 1) throw Error('raw data must never reach the stream');
    return snapshot;
  }, 5);
  const stream = monitor.events('viewer');
  try {
    assert.deepEqual((await stream.next()).value, {
      available: false,
      collectedAt: null,
      tunnels: [],
    });
    assert.deepEqual((await stream.next()).value, {
      ...snapshot,
      available: true,
    });
  } finally {
    await stream.return();
  }
});

function gate() {
  let resolve;
  const promise = new Promise((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

test(
  'only the last viewer aborts an in-flight sample while both iterator returns finish',
  { timeout: 2000 },
  async () => {
    const started = gate();
    const monitor = new VPNMonitor(async (_actor, signal) => {
      started.resolve(signal);
      await once(signal, 'abort');
      signal.throwIfAborted();
    });
    const a = monitor.events('first');
    const b = monitor.events('second');
    const aFrame = a.next();
    const bFrame = b.next();
    try {
      const signal = await started.promise;
      await a.return();
      assert.equal((await aFrame).done, true);
      assert.equal(signal.aborted, false);
      await b.return();
      assert.equal((await bFrame).done, true);
      assert.equal(signal.aborted, true);
    } finally {
      await Promise.all([a.return(), b.return()]);
    }
  },
);

test(
  'closing the subscription preserves an in-flight status query',
  { timeout: 2000 },
  async () => {
    const started = gate();
    const finish = gate();
    let reads = 0;
    const snapshot = { collectedAt: '2026-12-09T00:00:00Z', tunnels: [] };
    const monitor = new VPNMonitor(async (_actor, signal) => {
      reads++;
      started.resolve(signal);
      return finish.promise;
    });
    const stream = monitor.events('viewer');
    const frame = stream.next();
    const query = monitor.read('query');
    try {
      const signal = await started.promise;
      await stream.return();
      assert.equal((await frame).done, true);
      assert.equal(signal.aborted, false);
      finish.resolve(snapshot);
      assert.deepEqual(await query, { ...snapshot, available: true });
      assert.equal(reads, 1);
    } finally {
      finish.resolve(snapshot);
      await stream.return();
    }
  },
);

test(
  'a new viewer never receives the late result of the abandoned sample',
  { timeout: 2000 },
  async () => {
    const firstRead = gate();
    const secondRead = gate();
    const firstResult = gate();
    const secondResult = gate();
    let reads = 0;
    const monitor = new VPNMonitor((_actor, signal) => {
      const first = ++reads === 1;
      (first ? firstRead : secondRead).resolve(signal);
      return (first ? firstResult : secondResult).promise;
    });
    const a = monitor.events('old');
    const b = monitor.events('new');
    const snapshot = { collectedAt: '2026-12-09T00:01:00Z', tunnels: [] };
    try {
      const aFrame = a.next();
      const aSignal = await firstRead.promise;
      await a.return();
      assert.equal((await aFrame).done, true);
      assert.equal(aSignal.aborted, true);

      const bFrame = b.next();
      await secondRead.promise;
      firstResult.resolve({ ...snapshot, collectedAt: '2026-12-09T00:00:00Z' });
      secondResult.resolve(snapshot);
      assert.deepEqual((await bFrame).value, { ...snapshot, available: true });
      assert.equal(reads, 2);
    } finally {
      firstResult.resolve(snapshot);
      secondResult.resolve(snapshot);
      await Promise.all([a.return(), b.return()]);
    }
  },
);

test(
  'returning a VPN iterator closes the actual pending Core socket response',
  { timeout: 3000 },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'vpn-read-'));
    const socketPath = path.join(directory, 'core.sock');
    const responseOpen = gate();
    const responseClosed = gate();
    const server = http.createServer((req, res) => {
      res.once('close', () => responseClosed.resolve());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      responseOpen.resolve(req.url);
    });
    server.listen(socketPath);
    await once(server, 'listening');
    const request = http.request;
    t.mock.method(http, 'request', (options) => {
      assert.equal(options.socketPath, SOCKET);
      return request({ ...options, socketPath });
    });

    const monitor = new VPNMonitor((actor, signal) =>
      callCore(actor, '/vpn/status', undefined, 3000, signal),
    );
    const stream = monitor.events('viewer');
    const pending = stream.next();
    try {
      assert.equal(await responseOpen.promise, '/vpn/status');
      await stream.return();
      assert.equal((await pending).done, true);
      await responseClosed.promise;
    } finally {
      await stream.return();
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      await rm(directory, { recursive: true, force: true });
    }
  },
);
