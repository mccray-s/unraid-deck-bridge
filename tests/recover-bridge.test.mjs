import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the embedded helpers without access to the host process table or signals.
const script = fs.readFileSync(
  new URL('../scripts/recover-bridge.sh', import.meta.url),
  'utf8',
);
const body = script.slice(
  script.indexOf('const name = '),
  script.indexOf('const reg = base'),
);
function fixture() {
  const signals = [];
  const cli = {
    pid: 20,
    ppid: 19,
    exe: '/bin/node',
    image: 'old',
    state: 'S',
    start: '100',
    deleted: true,
    args: ['node', '/usr/local/sbin/unraid-api', 'start'],
  };
  const manager = { ...cli, pid: 21, ppid: 20, start: '101', args: ['PM2'] };
  const server = {
    ...cli,
    pid: 22,
    ppid: 21,
    start: '102',
    args: ['node /usr/local/unraid-api/dist/main.js'],
  };
  const tree = [manager, server];
  const data = {
    tree,
    cli,
    holder: 0,
    sameBytes: true,
    executable: '/bin/node (deleted)',
    mode: 0o755n,
  };
  const ctx = {
    data,
    process: { execPath: '/bin/node' },
    console: { log() {} },
    sleep: async () => {},
    exec: (command, args) => signals.push([command, ...args]),
    fs: {
      readFileSync: (path) =>
        path.endsWith('fdinfo/9') ? 'lock: FLOCK WRITE' : String(server.pid),
      realpathSync: (p) => p,
      existsSync: () => true,
      readdirSync: (path) =>
        path === '/proc/' + data.holder + '/fd' ? ['9'] : [],
      readlinkSync: () => data.executable,
      statSync: () => ({
        uid: 0n,
        nlink: 0n,
        isFile: () => true,
        mode: data.mode,
        dev: 1n,
        ino: 5n,
        size: 100n,
        ctimeNs: 7n,
      }),
    },
    spawnSync: (cmd, args) => {
      if (cmd === 'cmp') return { status: data.sameBytes ? 0 : 1 };
      assert.equal(cmd, 'pgrep');
      const children = tree.filter((p) => p.ppid === Number(args[1]));
      return {
        status: children.length ? 0 : 1,
        stdout: children.map((p) => p.pid).join('\n'),
      };
    },
  };
  const helpers = vm.runInNewContext(
    body +
      `
        state = pid => [data.cli, ...data.tree].find(p => p.pid === pid);
        proc = state;
        registration = () => ({ dir: '/job', status: { phase: 'activation', state: 'PENDING' } });
        inspect = () => data.plan();
        ({
          imageOf, cancel,
          descendants: (cli, api) => descendants(cli, { dev: 1n, ino: 5n }, api)
        });
      `,
    ctx,
  );
  data.plan = () => ({
    pid: cli.pid,
    pidfd: '20:777',
    api: server.pid,
    apiStart: server.start,
    dir: '/job',
    below: helpers.descendants(cli, server.pid),
  });
  return { ...helpers, data, signals, cli, manager, server, tree };
}
test('deleted runtime requires a trusted Node image and rejects writable or unrelated copies', () => {
  const f = fixture();
  assert.equal(f.imageOf(20).deleted, true);
  f.data.mode = 0o777n;
  assert.throws(() => f.imageOf(20), /Unverified deleted/);
  f.data.mode = 0o755n;
  f.data.executable = '/tmp/node (deleted)';
  f.data.sameBytes = false;
  assert.throws(() => f.imageOf(20), /Unverified relocated/);
  f.data.sameBytes = true;
  assert.equal(f.imageOf(20).exe, '/bin/node');
  f.data.executable = '/bin/bash (deleted)';
  assert.throws(() => f.imageOf(20), /Unverified deleted/);
});
test('only the verified start command receives signals, never its manager or API server', async () => {
  const f = fixture();
  const plan = f.data.plan();
  assert.equal(plan.below.length, 2);
  await assert.rejects(f.cancel(plan), /rollback timed out/);
  assert.deepEqual(f.signals, [
    ['/bin/kill', '-s', 'TERM', '20:777'],
    ['/bin/kill', '-s', 'KILL', '20:777'],
  ]);
});
test('changed descendants prevent escalation and a changed API prevents the first signal', async () => {
  const f = fixture(),
    plan = f.data.plan(),
    get = f.data.plan;
  f.data.plan = () => {
    if (f.signals.length) f.manager.start = '102';
    return get();
  };
  await assert.rejects(f.cancel(plan), /changed during exit/);
  assert.equal(f.signals.length, 1);
  const g = fixture(),
    action = g.data.plan();
  g.server.start = '333';
  await assert.rejects(g.cancel(action), /changed before signal/);
  assert.equal(g.signals.length, 0);
});
test('reject children of a probe, unexpected runtimes, writers, lock owners or deeper chains', () => {
  const f = fixture();
  assert.throws(() => f.descendants(f.cli, null), /Unverified API descendants/);
  for (const fields of [
    { image: 'other' },
    { deleted: false },
    { state: 'D' },
    { args: ['node', '/usr/local/bin/unraid-api', 'stop'] },
  ]) {
    f.tree[0] = { ...f.manager, ...fields };
    assert.throws(() => f.data.plan(), /Unverified API descendants/);
  }
  f.tree[0] = f.manager;
  f.data.holder = 21;
  assert.throws(() => f.data.plan(), /Unverified API descendants/);
  f.data.holder = 0;
  f.tree.push({ ...f.server, pid: 23, ppid: 22, start: '104' });
  assert.throws(() => f.data.plan(), /Unverified API descendants/);
});

test('a branch or an unverified live CLI must not use the deleted-image exception', () => {
  const f = fixture();
  f.cli.deleted = false;
  assert.throws(() => f.data.plan(), /Unverified API descendants/);
  f.cli.deleted = true;
  f.tree.push({ ...f.manager, pid: 24 });
  assert.throws(() => f.data.plan(), /Multiple or unknown child processes/);
});
