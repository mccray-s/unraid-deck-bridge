#!/bin/bash
# Full removal clears Bridge settings and task history. The Unraid API may restart.
# Run from Unraid Terminal. No diagnostics are uploaded.
(
  set -eu
  umask 077
  if [ "$(id -u)" != 0 ] || ! command -v node >/dev/null; then
    echo 'Bridge recovery failed: run as root with the Unraid Node runtime available.' >&2
    exit 1
  fi
  node --input-type=module - <<'JS'
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync as exec } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const name = 'unraid-deck-bridge';
const run = '/var/run/' + name,
  lock = run + '/install.lock';
const base = '/boot/config/plugins/' + name,
  rt = '/usr/local/emhttp/plugins/' + name;
const node = fs.realpathSync(process.execPath),
  shell = fs.realpathSync('/bin/bash');
const read = (f) => fs.readFileSync(f, 'utf8'),
  json = (f) => JSON.parse(read(f));
const digest = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
class RecoveryError extends Error {}
let stage = 'preflight',
  lastCheck = '',
  actionTaken = 'none';
const os = () => read('/etc/unraid-version').match(/^version="([0-9a-zA-Z.+-]{1,40})"$/m)?.[1];
const safeVersion = (v) => (typeof v === 'string' && /^\d{4}\.\d{2}\.\d{2}[a-z]?$/.test(v) ? v : 'unknown');
const pinned = '9f4e9258e92f0db37f75babdf6b798b45ce2e6447f6fed1b87e3274fa7de6e0d';
const url =
  'https://raw.githubusercontent.com/mccray-s/unraid-deck-bridge/669005884e71d1e15e43ad79cf8a4ec6e75a7630/packaging/remove.sh';
const ownLock = (p, l) => fs.readdirSync('/proc/' + p.pid + '/fd').some((fd) => owns(p, l, fd));
function check(ok, message) {
  if (!ok) throw new RecoveryError(message);
}
const builds = {
  '2026.10.29a': [
    '2026.10.29a-4c0ae45f48af',
    '658a51b47e05f7bdb0d294c4c1ebfa000eed4d0ab74858e6063c7f9b50569fc9',
  ],
  '2026.10.30': [
    '2026.10.30-7fc3c4216e03',
    'a91fffadde0c217a19c38f9843e5eec92ecfc41fb8d9fc40bbf749bda6d68e46',
  ],
  '2026.10.30a': [
    '2026.10.30a-52a1545bda73',
    '5002c2148f0497bfc9372cf77bb0f34b75f3f9c7ced71b8d9538df4968cde98f',
  ],
  '2026.11.07': [
    '2026.11.07-d5e43db8313b',
    '45920b9bb8a6223e36180b3ac7dba80be8acc5ffcddd6cc9788f93bb2f0ffa70',
  ],
  '2026.11.16': [
    '2026.11.16-f600067f45ff',
    'c1b3ad950fa2f1c0eee9919d01157365c511286575f2f5a2ee5639e44ef84966',
  ],
  '2026.12.07': [
    '2026.12.07-e6a291cf772a',
    'f47e02f1c12a7d9255e8b3fc83e6ddba0f1441565bbeecf1de9816247bf5241b',
  ],
  '2026.12.10': [
    '2026.12.10-d53cc1a49d43',
    'b00e6b756cb1e11e7d00aa0fd778f98690355b169143d771cfe40efb42ac7af8',
  ],
  '2026.12.13': [
    '2026.12.13-ba3cfede9739',
    '07226cc619a678821970276064b704c5953831f01766d228c3c6d2dc06639235',
  ],
  '2026.12.13a': [
    '2026.12.13a-82a459b0b8b2',
    '5115c44ab8572e5f6b145f81cf8e67339e2a1dbf6dd4edb5d007885f25274d85',
  ],
};

function state(pid) {
  const s = read('/proc/' + pid + '/stat');
  const f = s
    .slice(s.lastIndexOf(')') + 2)
    .trim()
    .split(' ');
  return { pid, start: f[19], ppid: Number(f[1]), state: f[0] };
}
// /proc/PID/exe points at the running image even after a package replaces it.
// Never open the stripped path: it might now point at a different executable.
const comparedImages = new Set();
function imageOf(pid) {
  const path = '/proc/' + pid + '/exe';
  const target = fs.readlinkSync(path);
  const deleted = target.endsWith(' (deleted)');
  const stat = fs.statSync(path, { bigint: true });
  const image = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':');
  if (!deleted) {
    const exe = fs.realpathSync(path);
    check(same(stat, fs.statSync(exe, { bigint: true })), 'Executable changed');
    return { exe, image, deleted };
  }
  const original = target.slice(0, -' (deleted)'.length);
  check(
    /\/node(js)?$/.test(original) &&
      stat.isFile() &&
      stat.uid === 0n &&
      stat.nlink === 0n &&
      !(stat.mode & 0o022n) &&
      !!(stat.mode & 0o111n),
    'Unverified deleted executable',
  );
  // A relocated Node is acceptable only if byte-identical to the live binary.
  // A replaced system Node must additionally match the worker and controller
  // by device and inode in the restricted activation path below.
  if (original !== node && !comparedImages.has(image)) {
    check(
      spawnSync('cmp', ['-s', path, node], { timeout: 5000 }).status === 0,
      'Unverified relocated Node image',
    );
    comparedImages.add(image);
  }
  return { exe: node, image, deleted };
}
function proc(pid) {
  check(Number.isSafeInteger(pid) && pid > 1, 'Invalid task PID');
  const a = state(pid),
    p = '/proc/' + pid;
  let image;
  try {
    image = imageOf(pid);
  } catch (e) {
    throw new RecoveryError('PID ' + pid + ' exe ' + errorText(e));
  }
  const args = read(p + '/cmdline')
    .split('\0')
    .slice(0, -1);
  const b = state(pid);
  check(a.start === b.start && fs.statSync(p).uid === 0, 'Process changed');
  return { ...b, ...image, args };
}
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
function lockStat() {
  const s = fs.lstatSync(lock, { bigint: true });
  check(s.isFile() && s.uid === 0n && s.nlink === 1n, 'Unexpected lock file');
  return s;
}
function owns(p, l, fd = 9) {
  const d = '/proc/' + p.pid;
  try {
    return (
      same(l, fs.statSync(d + '/fd/' + fd, { bigint: true })) &&
      /^lock:.*FLOCK.*WRITE/m.test(read(d + '/fdinfo/' + fd)) &&
      state(p.pid).start === p.start
    );
  } catch {
    return false;
  }
}
function free() {
  const l = lockStat();
  const fd = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    check(same(l, fs.fstatSync(fd, { bigint: true })), 'Lock replaced');
    const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    check([0, 1].includes(result.status) && same(l, lockStat()), 'Cannot check lock');
    return result.status === 0;
  } finally {
    fs.closeSync(fd);
  }
}
function childOf(p) {
  const result = spawnSync('pgrep', ['-P', String(p.pid)], { encoding: 'utf8' });
  if (result.status === 1) return null;
  check(result.status === 0 && /^\d+$/.test(result.stdout.trim()), 'Multiple or unknown child processes');
  const child = state(Number(result.stdout.trim()));
  check(child.ppid === p.pid, 'Child changed');
  return child.state === 'Z' ? null : proc(child.pid);
}
function match(p, exe, ...args) {
  return p.exe === exe && p.args.length === args.length + 1 && args.every((a, i) => p.args[i + 1] === a);
}
function registration() {
  const token = read(run + '/activation-job');
  check(/^post-install-[a-zA-Z0-9]+$/.test(token), 'Unexpected task name');
  const dir = run + '/' + token,
    job = json(dir + '/job.json'),
    status = json(dir + '/status.json');
  check(read(dir + '/owner') === token && job.dir === dir && job.token === token, 'Job ownership changed');
  check(Object.hasOwn(builds, job.version), 'Unsupported Bridge activation version');
  const [build, sha] = builds[job.version],
    root = rt + '/releases/' + build;
  check(
    job.candidate === root &&
      fs.realpathSync(root) === root &&
      fs.realpathSync('/var/log/plugins/' + name + '.plg') === base + '.plg' &&
      fs.realpathSync(base + '.plg') === base + '.plg' &&
      digest(base + '.plg') === sha,
    'Registration mismatch',
  );
  return { dir, status, job, root };
}
function trusted(path, hash) {
  check(fs.realpathSync(path) === path && digest(path) === hash, 'Bridge file mismatch');
}
function inspect() {
  const l = lockStat(),
    { dir, status, job, root } = registration();
  check(job.lock === l.dev + ':' + l.ino, 'Lock identity changed');
  const v = job.version;
  const controller = root + '/post-install.mjs';
  const script = root + '/activate.sh';
  const probeHash =
    v >= '2026.12.07'
      ? 'c106d88147395cb658750ecaa186f5aeac0ebbe7ccd70f5ff95e8d5bd5249085'
      : v === '2026.10.29a'
        ? '7edfa1945141245d1e0131f70dab4dcf50ba6b1cb3d1710244194dbaaff9982c'
        : '01a20addc5c2d8f825f1bf164f14907fca7c9efd3253f5c60f284f1d3206aafa';
  const ids = [];
  function track(p, label) {
    ids.push([p.pid, p.start, label]);
    return { pid: p.pid, start: p.start, dir, lock: job.lock, label, ids };
  }
  function probe(p, folder) {
    if (!p || p.deleted) return null;
    const mode = p.args[2];
    if (
      !['ready', 'decision', 'health', 'core'].includes(mode) ||
      !match(p, node, folder + '/api-runtime.mjs', mode) ||
      !owns(p, l)
    )
      return null;
    trusted(root + '/api-runtime.mjs', probeHash);
    return p.state === 'T' ? track(p, 'Bridge ' + mode + ' check') : null;
  }
  if (status.state === 'READY') {
    check(fs.realpathSync(rt + '/current') === root, 'Runtime changed');
    const supervisor = proc(Number(read(run + '/supervisor.pid').trim()));
    check(match(supervisor, shell, '/etc/rc.d/rc.unraid-deck-bridge', 'supervise'), 'Unexpected supervisor');
    trusted(
      fs.realpathSync('/etc/rc.d/rc.unraid-deck-bridge'),
      v >= '2026.12.07'
        ? '961ce560bb89b97c1a0cb304dc3825656c7920fbac300649fd5fef617eecd1c6'
        : '04eb067b229729e6af21fe4fac3602aaa27cfe367c460f6a88abc90c46ee03fa',
    );
    const self = track(supervisor, 'Bridge supervisor');
    const c = childOfRepair(supervisor, l);
    if (c) {
      trusted(root + '/repair.sh', 'dcd5718e03fd3aa87b0a479d8291e0a6fa5e4fa0cfa2ded054cfdbccb43bff6d');
      const repair = track(c, 'Bridge repair');
      return c.state === 'T' ? repair : probe(childOf(c), rt + '/current');
    }
    if (fs.readdirSync('/proc/' + supervisor.pid + '/fd').some((f) => owns(supervisor, l, f)))
      return { ...self, stopService: true };
    return null;
  }
  check(status.state === 'PENDING' && status.phase === 'activation', 'No current activation');
  trusted(
    controller,
    v === '2026.12.13a'
      ? '85fe2eca867ae50941e6ba047a2fe371dac7d05bc01343e62551b294b5a29869'
      : '71d7406904b58412fd834add25bc304b161944beb513dac08c10fef8c80c2d9e',
  );
  trusted(script, 'e3f9b0c7291032317bfa14859a4d6c4623cfab1253d420870e804d10aad65f93');
  const task = proc(status.pid),
    parent = proc(task.ppid);
  check(
    match(task, node, controller, 'activate', dir) &&
      match(parent, node, controller, 'run', dir) &&
      ownLock(task, l),
    'Unexpected activation controller',
  );
  const special = v === '2026.12.07' && os() === '7.4.1';
  if (parent.deleted || task.deleted)
    check(
      special && parent.deleted && task.deleted && parent.image === task.image && task.state === 'S',
      'Replaced controller image mismatch',
    );
  track(parent, 'worker');
  const top = track(task, 'Bridge controller');
  if (task.state === 'T') return top;
  const c = childOf(task);
  if (!c || !match(c, shell, script, root, job.backup, job.previous, job.version) || !ownLock(c, l))
    return null;
  const direct = track(c, 'Bridge activation');
  if (c.state === 'T') return direct;
  const leaf = childOf(c);
  const paused = probe(leaf, root);
  if (paused || !leaf || !special) return paused;
  return stalledCommand({ task, parent, sh: c, leaf, l, root, dir, job, probeHash });
}
function childOfRepair(supervisor, l) {
  const c = spawnSync('pgrep', ['-P', String(supervisor.pid)], { encoding: 'utf8' });
  check(c.status === 0 || c.status === 1, 'Cannot inspect supervisor');
  for (const id of c.stdout.trim().split(/\s+/).filter(Boolean)) {
    let p;
    try {
      p = proc(Number(id));
    } catch {
      continue;
    }
    if (p.ppid === supervisor.pid && match(p, shell, rt + '/current/repair.sh') && owns(p, l)) return p;
  }
  return null;
}

// The original 12.07 health check classifies PM2 workers by executable name.
// Normalize just the verified API PID in a private, hash-pinned copy. Keep
// authentication, uniqueness, version, Core and socket checks unchanged.
function compatibleProbe(root, probe, probeHash, service) {
  const source = read(probe);
  check(createHash('sha256').update(source).digest('hex') === probeHash, 'Changed health probe');
  const line = "const exe = fs.readlinkSync(path.join(base, 'exe'));";
  check(source.split(line).length === 2, 'Unrecognized health probe');
  const adapted = source.replace(
    line,
    "const link = fs.readlinkSync(path.join(base, 'exe'));\n" +
      '  const exe = Number(pid) === ' +
      service.pid +
      " && before.start === '" +
      service.start +
      "' ? link.replace(/ \\(deleted\\)$/, '') : link;",
  );
  fs.mkdirSync(temp + '/adapter', { recursive: true, mode: 0o700 });
  for (const [path, sha] of [
    ['/adapter/release-version.mjs', '797541698a2c169682dcb1236fb6879de67fa1f7e38931362790c9e268672580'],
    ['/adapter/release.json', 'dc6a1645d297a49f74cbfc3dabc43317dfc975eeb575f80ac23a0729c3be03ce'],
    ['/lifecycle-log.mjs', '223eb069b0e06b6e6004e12c7b61463300ea402f7d4a3af6911374d979846be3'],
  ]) {
    if (!fs.existsSync(temp + path)) fs.copyFileSync(root + path, temp + path, fs.constants.COPYFILE_EXCL);
    trusted(temp + path, sha);
  }
  const file = temp + '/api-runtime.mjs';
  if (!fs.existsSync(file)) fs.writeFileSync(file, adapted, { flag: 'wx', mode: 0o600 });
  check(read(file) === adapted, 'Health probe changed');
  return file;
}
function cleanupProbe() {
  for (const file of [
    '/api-runtime.mjs',
    '/adapter/release.json',
    '/adapter/release-version.mjs',
    '/lifecycle-log.mjs',
  ]) {
    try {
      fs.unlinkSync(temp + file);
    } catch {}
  }
  try {
    fs.rmdirSync(temp + '/adapter');
  } catch {}
}

// A completed API start can still have a detached manager and server below
// it. They are witnesses, never signal targets. Reject branches or lock owners.
function descendants(cli, l, api) {
  const ids = [];
  let previous = cli;
  for (;;) {
    const child = childOf(previous);
    if (!child) {
      check(
        spawnSync('pgrep', ['-P', String(previous.pid)], { stdio: 'ignore' }).status === 1,
        'Cannot verify end of child chain',
      );
      return ids;
    }
    check(
      api &&
        cli.deleted &&
        ids.length < 2 &&
        child.exe === node &&
        child.image === cli.image &&
        child.deleted &&
        child.state === 'S' &&
        !ownLock(child, l) &&
        !['unraid-api', 'cli.js', 'post-install.mjs', 'manager.mjs'].includes(
          (child.args[1] || '').split('/').pop(),
        ) &&
        BigInt(child.start) >= BigInt(previous.start),
      'Unverified API descendants',
    );
    ids.push([child.pid, child.start, child.image, child.ppid]);
    previous = child;
  }
}

// The earlier 7.4.1 installer can remain in do_wait after a check or a
// successful API start. Never cancel a write, an API daemon or the rollback.
function stalledCommand({ task, parent, sh, leaf, l, root, dir, job, probeHash }) {
  check(
    [task, sh, leaf].every((p) => p.state === 'S') && read('/proc/' + sh.pid + '/wchan').trim() === 'do_wait',
    'not a sleeping activation chain',
  );
  if (leaf.deleted) check(task.deleted && leaf.image === task.image, 'Unmatched deleted command image');
  const ticks = Number(
    exec('getconf', ['CLK_TCK'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
  );
  check(
    Number(read('/proc/uptime').split(' ')[0]) - Number(leaf.start) / ticks >= 45,
    'command younger than 45 seconds',
  );
  const probe = root + '/api-runtime.mjs';
  trusted(probe, probeHash);
  let label, api, apiStart;
  if (['ready', 'decision'].some((mode) => match(leaf, node, probe, mode)) && ownLock(leaf, l)) {
    label = 'Bridge ' + leaf.args[2] + ' probe';
  } else if (
    ['/usr/local/sbin/unraid-api', '/usr/local/bin/unraid-api'].some((cli) => match(leaf, node, cli, 'start'))
  ) {
    check(
      !ownLock(leaf, l) && fs.realpathSync(leaf.args[1]) === fs.realpathSync('/usr/local/sbin/unraid-api'),
      'unexpected API CLI',
    );
    const apiPath = '/var/log/.pm2/pids/unraid-api-0.pid';
    api = Number(read(apiPath));
    check(
      Number.isSafeInteger(api) && api > 1 && api !== leaf.pid && fs.existsSync('/proc/' + api + '/exe'),
      'API server identity unconfirmed',
    );
    const latest = read(base + '/logs/lifecycle.log')
      .trim()
      .split('\n')
      .slice(-20)
      .map((line) => JSON.parse(line))
      .reverse()
      .find((e) =>
        [
          'activation-start',
          'activation-failed',
          'api-stop',
          'api-start',
          'activation-ready',
          'job-status',
        ].includes(e.event),
      );
    check(
      latest?.event === 'api-start' &&
        latest.code === 'PRIMARY' &&
        latest.programVersion === job.version &&
        fs.realpathSync(rt + '/current') === root,
      'not the original API startup',
    );
    const service = proc(api);
    apiStart = service.start;
    check(
      service.exe === node && (!service.deleted || (task.deleted && service.image === task.image)),
      'Unexpected API executable',
    );
    const healthProbe = service.deleted ? compatibleProbe(root, probe, probeHash, service) : probe;
    check(
      spawnSync(node, [healthProbe, 'health'], { timeout: 17000, stdio: 'ignore' }).status === 0 &&
        Number(read(apiPath)) === api &&
        state(api).start === service.start,
      'API health not confirmed',
    );
    label = 'stalled start CLI (API healthy)';
  } else throw new RecoveryError('unrecognized or potentially mutating child; no signal sent');
  const below = descendants(leaf, l, api);
  // Bind the signal to a pidfs inode, including after the TERM grace period.
  const chain = [parent, task, sh, leaf].map((p) => {
    const pidfd = exec('/usr/bin/getino', ['-p', String(p.pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const current = proc(p.pid);
    check(
      /^\d+:\d+$/.test(pidfd) &&
        pidfd.startsWith(p.pid + ':') &&
        current.start === p.start &&
        current.ppid === p.ppid &&
        current.image === p.image &&
        current.deleted === p.deleted &&
        match(current, p.exe, ...p.args.slice(1)),
      'process identity changed',
    );
    return [p.start, pidfd, p.image];
  });
  return {
    cancel: true,
    below,
    apiStart,
    chain,
    dir,
    lock: job.lock,
    label,
    api,
    root,
    probeHash,
    pid: leaf.pid,
    start: leaf.start,
    pidfd: chain[3][1],
  };
}

async function cancel(a) {
  stage = 'confirm-stalled-command';
  function signal(which) {
    const now = inspect();
    check(
      JSON.stringify(a) === JSON.stringify(now) && state(a.pid).state === 'S',
      'command changed before signal',
    );
    if (a.api)
      check(
        Number(read('/var/log/.pm2/pids/unraid-api-0.pid')) === a.api &&
          state(a.api).start === a.apiStart &&
          a.pid !== a.api,
        'API changed before signal',
      );
    stage = 'signal-' + which;
    exec('/bin/kill', ['-s', which, a.pidfd], { stdio: 'ignore' });
    actionTaken = which + ' ' + a.label + ' pid=' + a.pid;
    console.log('Sent', actionTaken);
  }
  await sleep(3000);
  signal('TERM');
  stage = 'rollback';
  for (let i = 1; i <= 100; i++) {
    await sleep(1000);
    const { dir, status } = registration();
    check(dir === a.dir, 'activation changed during rollback');
    if (status.phase === 'activation' && status.state === 'PENDING') {
      if (i === 15 && fs.existsSync('/proc/' + a.pid) && state(a.pid).state === 'S') {
        check(JSON.stringify(a) === JSON.stringify(inspect()), 'command changed during exit');
        await sleep(1000);
        signal('KILL');
      }
      continue;
    }
    check(
      ['FAILED', 'READY'].includes(status.state) || status.phase === 'api-startup',
      'unexpected rollback status',
    );
    if (!free()) continue;
    check(!read(dir + '/worker.log').includes('Recovery incomplete:'), 'incomplete rollback');
    trusted(a.root + '/api-runtime.mjs', a.probeHash);
    check(
      spawnSync(node, [a.root + '/api-runtime.mjs', 'ready'], { timeout: 17000, stdio: 'ignore' }).status ===
        0,
      'API not ready after rollback',
    );
    console.log('Activation lock released and API ready.');
    return;
  }
  throw new RecoveryError('rollback timed out');
}

// Never print raw argv, environment, worker output, or GraphQL responses.
function errorText(e) {
  if (e instanceof RecoveryError) return e.message;
  const code = /^[A-Z_0-9]{1,40}$/.test(e.code) ? e.code : 'ERROR';
  const file = String(e.path || '');
  const known = [
    'activation-job',
    'status.json',
    'job.json',
    'supervisor.pid',
    'owner',
    'worker.log',
    'lifecycle.log',
    'unraid-api-0.pid',
    'api-runtime.mjs',
    'post-install.mjs',
    'activate.sh',
    'install.lock',
    'unraid-deck-bridge.plg',
    'getino',
    'kill',
    'pgrep',
    'curl',
    'flock',
    'exe',
    'cmdline',
    'stat',
    'wchan',
    'fd',
    'fdinfo',
    'current',
  ];
  let label = known.includes(file.split('/').pop()) ? file.split('/').pop() : '';
  if (/^\/proc\/\d+\/(exe|cmdline|stat|wchan|fd|fdinfo)(\/\d+)?$/.test(file)) label = file;
  if (e instanceof SyntaxError) return 'invalid JSON';
  return [code, label].filter(Boolean).join(' ');
}
function safe(fn, def = 'unknown') {
  try {
    return fn();
  } catch {
    return def;
  }
}
function processLabel(args) {
  if (
    args[0] === 'node /usr/local/unraid-api/dist/main.js' ||
    args[1] === '/usr/local/unraid-api/dist/main.js'
  )
    return 'API server';
  if (/^PM2 v[0-9.]+: God Daemon/.test(args[0] || '')) return 'PM2 manager';
  const file = (args[1] || '').split('/').pop();
  const files = [
    'post-install.mjs',
    'activate.sh',
    'api-runtime.mjs',
    'manager.mjs',
    'repair.sh',
    'remove.sh',
    'health.sh',
    'rc.unraid-deck-bridge',
    'unraid-api',
  ];
  if (!files.includes(file)) return 'other';
  const mode = args[2];
  const modes = [
    'activate',
    'run',
    'decision',
    'ready',
    'health',
    'core',
    'check',
    'register',
    'restore',
    'backup',
    'stop',
    'start',
    'restart',
    'plugins',
    'supervise',
    '--stop-only',
    '--standalone',
  ];
  if (file === 'unraid-api' && mode === 'plugins' && args[3] === 'install' && args[4] === name)
    return 'unraid-api plugins install Bridge';
  return modes.includes(mode) ? file + ' ' + mode : file;
}
function collect() {
  const report = [];
  const pidList = new Set();
  const add = (p) => {
    if (Number.isSafeInteger(p) && p > 1 && pidList.size < 12) pidList.add(p);
  };
  const installed = safe(() =>
    safeVersion(read(base + '.plg').match(/<PLUGIN\b[^>]*\bversion="([^"]+)"/)?.[1]),
  );
  report.push('Unraid=' + safe(os) + ' Bridge=' + installed + ' Node=' + process.version);
  const before = (readPath) =>
    safe(() => (fs.lstatSync(readPath).isSymbolicLink() ? 'link' : 'present'), 'absent/unreadable');
  report.push(
    'Registration=' +
      before('/var/log/plugins/' + name + '.plg') +
      ' current=' +
      before(rt + '/current') +
      ' lock=' +
      before(lock),
  );
  const locks =
    spawnSync('lslocks', ['-nr', '-o', 'PID,MODE,PATH'], { encoding: 'utf8', timeout: 2500 }).stdout || '';
  for (const line of locks.split('\n')) {
    const m = line.match(/^(\d+)\s+(WRITE\*?|READ\*?)\s+\/(?:var\/)?run\/unraid-deck-bridge\/install\.lock$/);
    if (m) {
      add(Number(m[1]));
      report.push('Lock PID=' + m[1] + ' mode=' + m[2]);
    }
  }
  const token = readPathToken();
  if (token) {
    try {
      const s = json(run + '/' + token + '/status.json');
      add(s.pid);
      const stageName =
        /^(activation(-lock)?|api-startup|native-(manager|hook)|registration|controller|detach|schedule)$/.test(
          s.phase,
        )
          ? s.phase
          : 'unknown';
      report.push(
        'Job=' +
          (['PENDING', 'READY', 'FAILED', 'SUPERSEDED'].includes(s.state) ? s.state : 'unknown') +
          ' phase=' +
          stageName +
          ' pid=' +
          (Number.isSafeInteger(s.pid) ? s.pid : 'unknown') +
          ([
            'ACTIVATION_FAILED',
            'LOCK_TIMEOUT',
            'LOCK_REPLACED',
            'API_STARTUP_TIMEOUT',
            'NATIVE_FAILED',
            'JOB_CANCELLED',
            'CONTROLLER_ERROR',
            'STALE_REGISTRATION',
          ].includes(s.code)
            ? ' code=' + s.code
            : ''),
      );
    } catch (e) {
      report.push('Job unavailable: ' + errorText(e));
    }
  } else report.push('No valid activation-job');
  const t = safe(
    () => [
      Number(read('/proc/uptime').split(' ')[0]),
      Number(exec('getconf', ['CLK_TCK'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })),
    ],
    [],
  );
  // Follow real descendants too: the API CLI closes fd 9 and is absent from lsof.
  for (const pid of pidList) {
    try {
      const p = state(pid);
      const command = safe(() => processLabel(read('/proc/' + pid + '/cmdline').split('\0')), 'unreadable');
      const wc = safe(() => read('/proc/' + pid + '/wchan').trim());
      const age = Math.floor(t[0] - Number(p.start) / t[1]);
      const exe = safe(() => readlink(pid), 'unavailable');
      report.push(
        'PID=' +
          pid +
          ' parent=' +
          p.ppid +
          ' state=' +
          p.state +
          ' age=' +
          (Number.isFinite(age) ? age + 's' : '?') +
          ' wait=' +
          (/^\w{1,40}$/.test(wc) ? wc : 'unknown') +
          ' exe=' +
          exe +
          ' command=' +
          command,
      );
      if (pidList.size < 12) {
        const children =
          spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 1500 }).stdout || '';
        for (const child of children.trim().split(/\s+/)) add(Number(child));
      }
    } catch (e) {
      report.push('PID=' + pid + ' ' + errorText(e));
    }
  }
  const log = base + '/logs/lifecycle.log';
  try {
    const st = fs.lstatSync(log);
    if (st.isFile() && st.size <= 262144) {
      const entries = read(log).trim().split('\n').slice(-6);
      for (const line of entries) {
        const x = safe(() => JSON.parse(line), null);
        if (!x || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x.timestamp)) continue;
        if (
          !/^(?:job-status|activation-(?:failed|start|deferred|ready)|api-(?:detected|wait-begin|wait-reason|wait-ready|start|stop|reload-required|reload-skipped|repair-start|repair-ready|repair-failed))$/.test(
            x.event,
          )
        )
          continue;
        const code =
          /^(?:PRIMARY|ROLLBACK|READY|FAILED|ACTIVATION_FAILED|ADAPTER_(?:CURRENT|DIFFERENT|MISSING|UNKNOWN)|DETECTION_UNKNOWN|API_NOT_READY|ADAPTER_RELOAD_REQUIRED|DISK_REPAIR_REQUIRED)$/.test(
            x.code,
          )
            ? ' ' + x.code
            : '';
        report.push(x.timestamp + ' ' + x.event + code);
      }
    }
  } catch (e) {
    report.push('Lifecycle log: ' + errorText(e));
  }
  return report;
}
function readPathToken() {
  const t = safe(() => read(run + '/activation-job'), '');
  return /^post-install-[a-zA-Z0-9]+$/.test(t) ? t : null;
}
function readlink(pid) {
  const path = fs.readlinkSync('/proc/' + pid + '/exe');
  if (path.endsWith(' (deleted)')) return 'deleted';
  const exe = path.split('/').pop();
  return ['bash', 'node', 'nodejs', 'sh', 'sleep', 'flock', 'php', 'unraid-api', 'deck-bridge-core'].includes(
    exe,
  )
    ? exe
    : 'other';
}
let saved = [];
function remember() {
  saved = safe(collect, []);
}
function reportFailure(err) {
  console.error('--- Bridge diagnostics BEGIN (v3) ---');
  console.error('stage=' + stage + ' reason=' + errorText(err));
  if (lastCheck) console.error('Last check:', lastCheck);
  console.error('Last action:', actionTaken);
  const now = safe(collect, []);
  if (saved.length && saved.join('\n') !== now.join('\n')) {
    console.error('Before action:');
    console.error(saved.join('\n'));
    console.error('At failure:');
  }
  if (now.length) console.error(now.join('\n'));
  console.error('--- Bridge diagnostics END ---');
  console.error('Please share only the diagnostics block after reviewing it.');
}

// Output from the pinned uninstaller may contain host-specific data.
function remove(mode) {
  const result = spawnSync(shell, [script, mode], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const output = (result.stdout || '') + '\n' + (result.stderr || '');
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const codes = [
      'Another Bridge lifecycle operation is running',
      'Bridge activation/repair tasks did not exit',
      'Bridge stop timed out',
      'Unsafe symlink in uninstall path',
      'Bridge lifecycle lock was replaced',
      'unraid-api failed',
      'Bridge removal/API recovery failed',
      'Official GraphQL removal verification failed',
      'Official API process identity is unknown',
      'Official API request unavailable',
      'Official API authentication or query failed',
      'Bridge processes remain',
      'Bridge remnant remains',
      'Bridge API metadata remains',
      'Invalid API metadata',
      'Unsafe official API local session',
      'ENOSPC',
      'EROFS',
      'EACCES',
      'ENOENT',
    ];
    const known = codes.filter((x) => output.includes(x));
    throw new RecoveryError('uninstaller exit=' + result.status + ' ' + known.join(', '));
  }
  if (mode === '--standalone') {
    check(/^Bridge removal verified$/m.test(result.stdout), 'Missing removal verification');
    console.log('Bridge removal verified');
  }
}
async function recover() {
  if (free()) return;
  console.log('Bridge is busy. Checking the active task...');
  let serviceStopped = false,
    previous = '';
  const sent = new Set(),
    until = Date.now() + 120000;
  while (!free()) {
    check(Date.now() < until, 'Lock still busy after two minutes');
    let action;
    try {
      action = inspect();
      lastCheck = action ? 'Verified ' + action.label : 'No verified recovery target';
    } catch (e) {
      lastCheck = errorText(e);
    }
    const key = JSON.stringify(action);
    if (action && key === previous && !sent.has(key)) {
      remember();
      unchanged();
      const current = proc(action.pid);
      check(current.start === action.start, 'Process changed');
      if (action.cancel) {
        console.log('Checking the stalled command:', action.label, 'descendants:', action.below.length);
        await cancel(action);
        return;
      }
      if (action.stopService && !serviceStopped) {
        stage = 'stop-bridge';
        actionTaken = 'stopping verified Bridge supervisor';
        console.log('Stopping the verified Bridge service holding the lock...');
        remove('--stop-only');
        serviceStopped = true;
      } else if (!action.stopService && current.state === 'T') {
        process.kill(action.pid, 'SIGCONT');
        actionTaken = 'SIGCONT ' + action.label + ' pid=' + action.pid;
        console.log('Resumed', action.label, 'PID', action.pid);
      }
      stage = 'wait-lock';
      sent.add(key);
    }
    previous = key;
    await sleep(1000);
  }
  console.log('Bridge lock released.');
}
const reg = base + '.plg';
const fingerprint = () => (fs.existsSync(reg) ? digest(reg) : 'absent');
let initial, script, temp;
function unchanged() {
  check(initial === fingerprint(), 'Registration changed');
  check(digest(script) === pinned, 'Uninstaller checksum changed');
}
try {
  check(process.getuid() === 0, 'Root required');
  for (const path of [run, lock, reg])
    check(!fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(), 'Unexpected Bridge path');
  initial = fingerprint();
  temp = fs.mkdtempSync('/tmp/bridge-recovery-');
  script = temp + '/remove.sh';
  const local = rt + '/current/remove.sh';
  // Only run an exact copy of the pinned, tested remover.
  if (safe(() => fs.statSync(local).isFile() && digest(local) === pinned, false)) {
    stage = 'local-copy';
    fs.copyFileSync(local, script, fs.constants.COPYFILE_EXCL);
  } else {
    stage = 'download';
    console.log('Downloading the pinned Bridge uninstaller...');
    const result = spawnSync('curl', ['-fsS', '--max-time', '45', url, '-o', script], {
      stdio: 'ignore',
      timeout: 50000,
    });
    if (result.error) throw result.error;
    check(result.status === 0, 'curl exit=' + result.status);
  }
  stage = 'checksum';
  unchanged();
  if (fs.existsSync(lock)) {
    stage = 'wait-lock';
    await recover();
  }
  stage = 'registration';
  unchanged();
  if (!saved.length) remember();
  stage = 'uninstall';
  console.log('Running the verified Bridge uninstaller...');
  remove('--standalone');
} catch (e) {
  reportFailure(e);
  process.exitCode = 1;
} finally {
  if (script)
    try {
      fs.unlinkSync(script);
    } catch {}
  if (temp) cleanupProbe();
  if (temp)
    try {
      fs.rmdirSync(temp);
    } catch {}
}
JS
) 2>&1
