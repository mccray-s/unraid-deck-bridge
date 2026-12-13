import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSchema, validate, parse } from 'graphql';
import {
  DeckBridgeGPUEventsResolver,
  DeckBridgeGPUQueriesResolver,
} from '../dist/gpu.js';
import { MetricsMonitor } from '../dist/metrics.js';
test('GPU permissions apply independently to status and subscription', () => {
  for (const [Type, method] of [
    [DeckBridgeGPUQueriesResolver, 'status'],
    [DeckBridgeGPUEventsResolver, 'deckBridgeGPUMetrics'],
  ]) {
    const [rule] = Reflect.getMetadata(
      '__PERMISSIONS__',
      Type.prototype[method],
    );
    assert.equal(rule.resource, 'INFO');
    assert.equal(rule.action, 'READ_ANY');
    assert.throws(() => new Type()[method]({}));
  }
});
test('GPU query and stream agree with the private transport schema', () => {
  const schema = buildSchema(
    readFileSync(
      new URL('../contracts/schema.graphql', import.meta.url),
      'utf8',
    ),
  );
  const device = JSON.parse(
    readFileSync(new URL('../contracts/openapi.json', import.meta.url), 'utf8'),
  ).components.schemas.GPUDevice;
  const fields = schema.getType('DeckBridgeGPUDevice').getFields();
  assert.deepEqual(
    Object.keys(fields).sort(),
    Object.keys(device.properties).sort(),
  );
  const scalars = {
    string: 'String',
    integer: 'Int',
    number: 'Float',
    boolean: 'Boolean',
  };
  for (const [key, f] of Object.entries(fields)) {
    const scalar = scalars[device.properties[key].type];
    assert.equal(
      String(f.type),
      scalar + (device.required.includes(key) ? '!' : ''),
      key,
    );
  }
  assert.deepEqual(
    validate(
      schema,
      parse(
        `query Snapshot {deckBridge {gpu {status {...Metrics}}}} subscription Live {deckBridgeGPUMetrics {...Metrics}} fragment Metrics on DeckBridgeGPUSnapshot {available collectedAt devices { ${Object.keys(fields).join(' ')} }}`,
      ),
    ),
    [],
  );
});
test('GPU frames share one read, isolate unavailable cards, and clear failed snapshots', async () => {
  let reads = 0;
  const devices = [
    { id: 'one', status: 'OK', utilizationPercent: 0 },
    { id: 'two', status: 'MISSING_TOOL' },
  ];
  const m = new MetricsMonitor(
    async () => {
      if (++reads > 1) throw Error('private');
      return { devices };
    },
    () => ({ available: false, devices: [] }),
    25,
  );
  const a = m.events('a'),
    b = m.events('b');
  try {
    const [x, y, q] = await Promise.all([a.next(), b.next(), m.read('c')]);
    assert.equal(reads, 1);
    assert.deepEqual(x.value, { available: true, devices });
    assert.deepEqual(x.value, y.value);
    assert.deepEqual(q, x.value);
    assert.deepEqual((await a.next()).value, { available: false, devices: [] });
  } finally {
    await Promise.all([a.return(), b.return()]);
  }
});
