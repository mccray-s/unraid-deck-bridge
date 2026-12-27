import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { assertReleased, lifecycle, stallApi } from './helpers/lifecycle.mjs';

function prepared(t, options = {}) {
  const f = lifecycle(t, { previous: true, ...options });
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return f;
}
function oldRuntime(f) {
  assert.equal(
    fs.readlinkSync(path.join(f.runtime, 'current')),
    path.join(f.runtime, 'releases/0.1.1-00c5ac46d699'),
  );
  assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'old\n');
}
function untouchedAPI(f) {
  assert.equal(fs.readFileSync(f.moduleFile, 'utf8'), 'official-old\n');
  assert.equal(fs.readFileSync(f.apiState, 'utf8'), 'running\n');
}
for (const previous of [false, true]) {
  test(`prepare only stages candidate and schedules activation (${previous ? 'update' : 'first install'})`, (t) => {
    const f = prepared(t, { previous });
    assert.deepEqual(f.events(), ['manager preflight', 'schedule']);
    untouchedAPI(f);
    if (previous) oldRuntime(f);
    else {
      assert.ok(!fs.existsSync(path.join(f.runtime, 'current')));
      assert.ok(!fs.existsSync(f.service));
      assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'stopped\n');
    }
    const backup = f.activationArgs().at(-3);
    assert.deepEqual(fs.readdirSync(backup), []);
  });
  test(`schedule failure leaves runtime untouched (${previous ? 'update' : 'first install'})`, (t) => {
    const f = lifecycle(t, { previous, fail: 'schedule' });
    assert.notEqual(f.run().status, 0);
    assert.deepEqual(f.events(), ['manager preflight', 'schedule']);
    untouchedAPI(f);
    if (previous) oldRuntime(f);
    else
      assert.ok(
        !fs.existsSync(f.service) &&
          !fs.existsSync(path.join(f.runtime, 'current')),
      );
  });
}
for (const guard of [
  'no registration',
  'wrong version',
  'wrong target',
  'superseded current',
  'no lock',
  'wrong lock',
  'redirected rc',
  'redirected previous',
]) {
  test(`activation rejects ${guard} without runtime or API mutation`, (t) => {
    const f = prepared(t);
    if (guard !== 'no registration') f.commit();
    if (guard === 'wrong version')
      fs.writeFileSync(
        path.join(f.root, 'boot/plugins/unraid-deck-bridge.plg'),
        '<PLUGIN name="unraid-deck-bridge" version="2020.01.01"/>',
      );
    if (guard === 'wrong target') {
      const registered = path.join(
        f.root,
        'log/plugins/unraid-deck-bridge.plg',
      );
      fs.unlinkSync(registered);
      fs.symlinkSync(f.moduleFile, registered);
    }
    if (guard === 'superseded current') {
      fs.unlinkSync(path.join(f.runtime, 'current'));
      fs.symlinkSync(f.candidate, path.join(f.runtime, 'current'));
    }
    if (guard === 'redirected rc') {
      fs.renameSync(
        path.dirname(f.service),
        path.join(f.root, 'redirected-rc'),
      );
      fs.symlinkSync(
        path.join(f.root, 'redirected-rc'),
        path.dirname(f.service),
      );
    }
    if (guard === 'redirected previous') {
      const previous = path.join(f.runtime, 'releases/0.1.1-00c5ac46d699');
      fs.renameSync(previous, path.join(f.root, 'redirected-previous'));
      fs.symlinkSync(path.join(f.root, 'redirected-previous'), previous);
    }
    const before = f.events();
    const args = f.activationArgs();
    if (guard === 'wrong lock') args[3] = path.join(f.root, 'unrelated.lock');
    const result = f.run(guard === 'no lock' ? args.slice(4) : args);
    assert.notEqual(result.status, 0);
    assert.deepEqual(f.events(), before);
    untouchedAPI(f);
    assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'old\n');
  });
}
test('activation snapshots actual old rc, switches runtime and checks Core before touching API', (t) => {
  const f = prepared(t);
  fs.appendFileSync(f.service, '# changed after preparation\n');
  const actualService = fs.readFileSync(f.service, 'utf8');
  f.commit();
  const result = f.activate({ API_FLUSH_VALUE: 'shutdown-flushed' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readlinkSync(path.join(f.runtime, 'current')), f.candidate);
  assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'new\n');
  const backup = f.activationArgs().at(-3);
  assert.equal(
    fs.readFileSync(path.join(backup, 'module'), 'utf8'),
    'shutdown-flushed\n',
  );
  assert.equal(
    fs.readFileSync(path.join(backup, 'service'), 'utf8'),
    actualService,
  );
});
test('old Core stop failure preserves old runtime without API mutation or restart', (t) => {
  const f = prepared(t);
  f.commit();
  assert.notEqual(f.activate({ FAIL_AT: 'core-stop' }).status, 0);
  oldRuntime(f);
  untouchedAPI(f);
  assert.deepEqual(f.events(), [
    'manager preflight',
    'schedule',
    'stop-only old',
  ]);
});
for (const previous of [false, true]) {
  for (const fail of [
    'core-start',
    'core-health',
    'api-stop',
    'backup',
    'register',
    'import',
    'plugins',
    'start-once',
    'health',
  ]) {
    test(`activation ${fail} failure recovers ${previous ? 'old runtime' : 'absent runtime'} and retains native commit`, (t) => {
      const f = prepared(t, { previous });
      const persistent = path.join(f.root, 'boot/plugins/unraid-deck-bridge');
      const preserved = {
        'state/operations/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json':
          '{"taskId":"task-42","phase":"pulling"}\n',
        'backups/retained/task-42.json': '{"id":"task-42","state":"running"}\n',
        'recovery/pending.json':
          '{"taskId":"task-42","candidate":"container-42"}\n',
      };
      for (const [file, bytes] of Object.entries(preserved)) {
        fs.mkdirSync(path.dirname(path.join(persistent, file)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(persistent, file), bytes);
      }
      f.commit();
      const result = f.activate({ FAIL_AT: fail });
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      if (previous) oldRuntime(f);
      else {
        assert.ok(!fs.existsSync(path.join(f.runtime, 'current')));
        assert.ok(!fs.existsSync(f.service));
        assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'stopped\n');
      }
      untouchedAPI(f);
      const apiReached = !['core-start', 'core-health'].includes(fail);
      assert.equal(f.events().includes('api start'), apiReached);
      assert.equal(
        f.events().includes('manager restore'),
        !['core-start', 'core-health', 'api-stop', 'backup'].includes(fail),
      );
      assert.ok(fs.existsSync(f.candidate));
      for (const [file, bytes] of Object.entries(preserved))
        assert.equal(
          fs.readFileSync(path.join(persistent, file), 'utf8'),
          bytes,
        );
      assert.ok(
        fs.existsSync(path.join(f.root, 'boot/plugins/unraid-deck-bridge.plg')),
      );
    });
  }
}
test('failed activation retains live candidate and recovery files when candidate refuses to drain', (t) => {
  const f = prepared(t);
  f.commit();
  const result = f.activate({ FAIL_AT: 'health', FAIL_CORE_STOP: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Recovery incomplete/);
  assert.equal(fs.readlinkSync(path.join(f.runtime, 'current')), f.candidate);
  assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'new\n');
  assert.ok(!f.events().includes('oldcore start'));
  assert.ok(fs.existsSync(path.join(f.activationArgs().at(-3), 'service')));
  assert.ok(f.events().includes('api start'));
});

test('healthy loaded adapter preserves API process and registration bytes', (t) => {
  const f = prepared(t);
  f.commit();
  const result = f.activate({ DISK_CURRENT: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readlinkSync(path.join(f.runtime, 'current')), f.candidate);
  assert.equal(fs.readFileSync(f.coreState, 'utf8'), 'new\n');
  untouchedAPI(f);
  assert.ok(!f.events().some((event) => event.startsWith('api ')));
  assert.ok(!f.events().includes('manager register'));
});

test('missing loaded adapter reloads once without rewriting correct disk state', (t) => {
  const f = prepared(t);
  f.commit();
  const result = f.activate({ DISK_CURRENT: '1', RUNTIME_MISSING: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(f.moduleFile, 'utf8'), 'official-old\n');
  assert.equal(f.events().filter((event) => event === 'api stop').length, 1);
  assert.equal(f.events().filter((event) => event === 'api start').length, 1);
  assert.ok(!f.events().includes('manager register'));
});

test('unknown runtime defers activation without changing either service', (t) => {
  const f = prepared(t);
  f.commit();
  const result = f.activate({ RUNTIME_UNKNOWN: '1' });
  assert.equal(result.status, 75, result.stdout + result.stderr);
  oldRuntime(f);
  untouchedAPI(f);
  assert.ok(!f.events().some((event) => event.startsWith('api ')));
});

test('a stalled start CLI cannot strand a healthy activation or restart the API twice', (t) => {
  const f = prepared(t);
  f.commit();
  stallApi(f, 'start', { after: true });
  const result = f.activate();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /unraid-api start timed out/);
  assert.equal(f.events().filter((line) => line === 'api start').length, 1);
  assert.equal(fs.readlinkSync(path.join(f.runtime, 'current')), f.candidate);
  assert.equal(fs.readFileSync(f.apiState, 'utf8'), 'running\n');
  assertReleased(f);
});

for (const action of ['stop', 'plugins', 'start']) {
  test(`stalled ${action} rolls back, preserves unrelated state and releases the install lock`, (t) => {
    const f = prepared(t);
    f.commit();
    stallApi(f, action, { once: true, after: action === 'stop' });
    const result = f.activate();
    assert.equal(result.status, 124, result.stdout + result.stderr);
    assert.match(result.stderr, /timed out/);
    assert.equal(f.events().includes('manager restore'), action !== 'stop');
    oldRuntime(f);
    untouchedAPI(f);
    assertReleased(f);
    assert.equal(f.activate().status, 0);
  });
}

test('activation and rollback start both time out without keeping the lock', (t) => {
  const f = prepared(t);
  f.commit();
  stallApi(f, 'start');
  const result = f.activate();
  assert.equal(result.status, 124, result.stdout + result.stderr);
  assert.match(result.stdout, /Recovery incomplete/);
  assert.equal(f.events().filter((line) => line === 'api start').length, 2);
  assert.ok(fs.existsSync(path.join(f.activationArgs().at(-3), 'module')));
  assertReleased(f);
});

test('a timed-out stop leaves an already responding API alone', (t) => {
  const f = prepared(t);
  f.commit();
  stallApi(f, 'stop');
  const result = f.activate();
  assert.equal(result.status, 124, result.stdout + result.stderr);
  assert.equal(f.events().includes('api start'), false);
  assert.equal(f.events().includes('manager register'), false);
  oldRuntime(f);
  untouchedAPI(f);
  assertReleased(f);
});

test('ordinary CLI failure cannot impersonate a timeout with healthy probes', (t) => {
  const f = prepared(t);
  f.commit();
  fs.appendFileSync(
    path.join(f.bin, 'unraid-api'),
    '\nif [ "$1" = start ]; then exit 124; fi\n',
  );
  const result = f.activate();
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /timed out/);
  oldRuntime(f);
});
