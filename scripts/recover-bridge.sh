#!/bin/bash
# Unraid Terminal. Removes Deck Bridge including its own settings and task history.
# The Unraid API may briefly restart. Never delete install.lock or kill a PID by name.
(
  set -eu
  [ "$(id -u)" = 0 ] || { echo 'Use the Unraid root terminal.'; exit 1; }
  umask 077
  name=unraid-deck-bridge
  reg=/boot/config/plugins/$name.plg
  run=/var/run/$name
  lock=$run/install.lock
  runtime=/usr/local/emhttp/plugins/$name
  if [ -L "$run" ] || [ -L "$lock" ] || [ -L "$reg" ]; then
    echo 'Unexpected Bridge path. Stopping.'
    exit 1
  fi
  registration() {
    if [ -f "$reg" ]; then sha256sum "$reg"; else echo absent; fi
  }
  before=$(registration)
  check_registration() {
    [ "$before" = "$(registration)" ] || { echo 'Plugin changed. Stopping.'; exit 1; }
  }
  script=$(mktemp /tmp/bridge-remove.XXXXXXXX)
  trap 'rm -f -- "$script"' EXIT
  sum=9f4e9258e92f0db37f75babdf6b798b45ce2e6447f6fed1b87e3274fa7de6e0d
  source_url=https://raw.githubusercontent.com/mccray-s/unraid-deck-bridge/669005884e71d1e15e43ad79cf8a4ec6e75a7630/packaging/remove.sh
  verify() { echo "$sum  $script" | sha256sum -c - >/dev/null; }
  if ! { [ -f "$runtime/current/remove.sh" ] && cp "$runtime/current/remove.sh" "$script" && verify; }; then
    echo 'Downloading the pinned Bridge uninstaller...'
    curl -fsS --max-time 45 "$source_url" -o "$script"
  fi
  verify || { echo 'Checksum mismatch. Stopping.'; exit 1; }
  check_registration
  if [ -e "$lock" ]; then
    node --input-type=module - "$script" <<'JS'
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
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
function check(ok, message) {
  if (!ok) throw Error(message);
}
const builds = {
  '2026.10.29a': [
    '2026.10.29a-4c0ae45f48af',
    '658a51b47e05f7bdb0d294c4c1ebfa000eed4d0ab74858e6063c7f9b50569fc9',
  ],
  '2026.10.30': ['2026.10.30-7fc3c4216e03', 'a91fffadde0c217a19c38f9843e5eec92ecfc41fb8d9fc40bbf749bda6d68e46'],
  '2026.10.30a': [
    '2026.10.30a-52a1545bda73',
    '5002c2148f0497bfc9372cf77bb0f34b75f3f9c7ced71b8d9538df4968cde98f',
  ],
  '2026.11.07': ['2026.11.07-d5e43db8313b', '45920b9bb8a6223e36180b3ac7dba80be8acc5ffcddd6cc9788f93bb2f0ffa70'],
  '2026.11.16': ['2026.11.16-f600067f45ff', 'c1b3ad950fa2f1c0eee9919d01157365c511286575f2f5a2ee5639e44ef84966'],
  '2026.12.07': ['2026.12.07-e6a291cf772a', 'f47e02f1c12a7d9255e8b3fc83e6ddba0f1441565bbeecf1de9816247bf5241b'],
  '2026.12.10': ['2026.12.10-d53cc1a49d43', 'b00e6b756cb1e11e7d00aa0fd778f98690355b169143d771cfe40efb42ac7af8'],
  '2026.12.13': ['2026.12.13-ba3cfede9739', '07226cc619a678821970276064b704c5953831f01766d228c3c6d2dc06639235'],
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
function proc(pid) {
  check(Number.isSafeInteger(pid) && pid > 1, 'Invalid task PID');
  const a = state(pid),
    p = '/proc/' + pid;
  const exe = fs.realpathSync(p + '/exe'),
    args = read(p + '/cmdline')
      .split('\0')
      .slice(0, -1);
  const b = state(pid);
  check(a.start === b.start && fs.statSync(p).uid === 0, 'Process changed');
  return { ...b, exe, args };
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
    if (!p) return null;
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
      owns(task, l),
    'Unexpected activation controller',
  );
  track(parent, 'worker');
  const top = track(task, 'Bridge controller');
  if (task.state === 'T') return top;
  const c = childOf(task);
  if (!c || !match(c, shell, script, root, job.backup, job.previous, job.version) || !owns(c, l)) return null;
  const direct = track(c, 'Bridge activation');
  if (c.state === 'T') return direct;
  return probe(childOf(c), root);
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
function diagnostics() {
  const result = spawnSync('lslocks', ['-nr', '-o', 'PID,COMMAND,MODE,PATH'], { encoding: 'utf8' });
  const lines = (result.stdout || '').split('\n').filter((x) => x.endsWith('/unraid-deck-bridge/install.lock'));
  for (const line of lines) console.log('Lock:', line);
  try {
    const { job, status } = registration();
    console.log('Bridge:', job.version, status.state, status.phase, 'PID', status.pid);
  } catch {}
  const ids = (spawnSync('lsof', ['-t', lock], { encoding: 'utf8' }).stdout || '')
    .trim()
    .split(/\s+/)
    .filter((x) => /^\d+$/.test(x))
    .slice(0, 20);
  if (ids.length)
    spawnSync('ps', ['-p', ids.join(','), '-o', 'pid,ppid,stat,etime,wchan:22,comm'], { stdio: 'inherit' });
}
try {
  if (!free()) {
    console.log('Bridge is busy. Checking the task before uninstalling...');
    let serviceStopped = false;
    const sent = new Set(),
      until = Date.now() + 120000;
    let last = 'Waiting for release',
      previous = '',
      reported = false;
    while (!free()) {
      if (Date.now() >= until) throw Error('Lock still busy after two minutes. ' + last);
      let action;
      try {
        action = inspect();
        last = action ? 'Waiting for resumed task' : 'No verified paused Bridge task';
      } catch (e) {
        last = e.code || e.message;
      }
      if (!reported) {
        diagnostics();
        reported = true;
      }
      const key = JSON.stringify(action);
      if (action && key === previous && !sent.has(key)) {
        const current = proc(action.pid);
        if (current.start !== action.start) throw Error('Process changed');
        if (action.stopService && !serviceStopped) {
          console.log('Stopping the verified Bridge service holding the lock...');
          const result = spawnSync('/bin/bash', [process.argv[2], '--stop-only'], { stdio: 'inherit' });
          check(result.status === 0, 'Bridge service stop failed');
          serviceStopped = true;
        } else if (!action.stopService && current.state === 'T') {
          // Continue only an identified, suspended Bridge process. No forced termination.
          process.kill(action.pid, 'SIGCONT');
          console.log('Resumed', action.label, 'PID', action.pid);
        }
        sent.add(key);
      }
      previous = key;
      await sleep(1000);
    }
    console.log('Bridge lock released.');
  }
} catch (e) {
  console.error('Stopped:', e.message);
  diagnostics();
  process.exitCode = 1;
}
JS
  fi
  check_registration
  echo 'Running the verified Bridge uninstaller...'
  bash "$script" --standalone
) 2>&1
