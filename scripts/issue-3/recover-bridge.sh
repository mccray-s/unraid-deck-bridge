#!/bin/bash
# Only for #3 on Unraid 7.4.1 / Bridge 2026.12.07. Removes Bridge data; API may restart.
(
  set -euo pipefail
  umask 077
  fail() { echo "Stopped: $*" >&2; exit 1; }
  name=unraid-deck-bridge
  base=/boot/config/plugins/$name
  run=/var/run/$name
  root=/usr/local/emhttp/plugins/$name
  release=$root/releases/2026.12.07-e6a291cf772a
  lock=$run/install.lock
  [[ $EUID = 0 && ! -L $run && ! -L $lock && ! -L $base.plg ]] || fail "Unexpected environment"
  grep -qx 'version="7.4.1"' /etc/unraid-version || fail "Unexpected Unraid version"
  [[ $(realpath "$release") = "$release" ]] || fail "Release unavailable"
  tmp=$(mktemp)
  trap 'rm -f -- "$tmp"' EXIT
  cp "$release/remove.sh" "$tmp"
  verify() {
    sha256sum --status -c - <<SUM
f47e02f1c12a7d9255e8b3fc83e6ddba0f1441565bbeecf1de9816247bf5241b  $base.plg
71d7406904b58412fd834add25bc304b161944beb513dac08c10fef8c80c2d9e  $release/post-install.mjs
e3f9b0c7291032317bfa14859a4d6c4623cfab1253d420870e804d10aad65f93  $release/activate.sh
6179a3d7b269fd65f86c363262ce85d670e19f654e0bf139c1c0ab805d0f34d8  $tmp
SUM
  }
  verify || fail "Unexpected Bridge files"
  if [[ -f $lock ]] && ! flock -n 9 9<"$lock"; then
    job=$(cat "$run/activation-job")
    [[ $job =~ ^post-install-[a-zA-Z0-9]+$ ]] || fail "Unknown job"
    dir=$run/$job
    identity() {
      local p=$1
      [[ $p =~ ^[1-9][0-9]+$ && $(stat -c %u "/proc/$p") = 0 ]] || return 1
      local ref start
      ref=$(getino -p "$p") && [[ $ref =~ ^[0-9]+:[0-9]+$ ]] || return 1
      start=$(awk '{sub(/^.*\) /,""); if ($1=="S") print $20}' "/proc/$p/stat")
      [[ $start =~ ^[0-9]+$ ]] && echo "$start $ref"
    }
    target() {
      verify && [[ $(cat "$run/activation-job") = "$job" && $(cat "$dir/owner") = "$job" ]] || return 1
      [[ $(realpath "$root/current") = "$release" && $(realpath "/var/log/plugins/$name.plg") = "$base.plg" ]] || return 1
      jq -e --arg d "$dir" --arg r "$release" --arg l "$(stat -c %d:%i "$lock")" '.dir==$d and .candidate==$r and .lock==$l' "$dir/job.json" >/dev/null || return 1
      local pid sh cli p
      pid=$(jq -er 'select(.state=="PENDING" and .phase=="activation")|.pid' "$dir/status.json") || return 1
      identity "$pid" || return 1
      sh=$(pgrep -P "$pid") && identity "$sh" || return 1
      cli=$(pgrep -P "$sh") && identity "$cli" || return 1
      for p in "$pid" "$sh"; do
        [[ /proc/$p/fd/9 -ef $lock ]] && grep -Eq '^lock:.*FLOCK.*WRITE' "/proc/$p/fdinfo/9" || return 1
      done
      [[ /proc/$pid/exe -ef /proc/$cli/exe && /proc/$sh/exe -ef /bin/bash ]] || return 1
      [[ $(readlink "/proc/$pid/exe") =~ /node(js)?(\ \(deleted\))?$ ]] || return 1
      [[ $(cat "/proc/$sh/wchan") = do_wait && $(ps -p "$cli" -o etimes=) -ge 120 ]] || return 1
      [[ $(cat /var/log/.pm2/pids/unraid-api-0.pid 2>/dev/null || :) != "$cli" ]] || return 1
      local -a a
      mapfile -d '' -t a < "/proc/$pid/cmdline" || return 1
      [[ ${#a[@]} = 4 && ${a[1]} = "$release/post-install.mjs" && ${a[2]} = activate && ${a[3]} = "$dir" ]] || return 1
      mapfile -d '' -t a < "/proc/$sh/cmdline" || return 1
      [[ ${#a[@]} = 6 && ${a[1]} = "$release/activate.sh" && ${a[2]} = "$release" && ${a[5]} = 2026.12.07 ]] || return 1
      mapfile -d '' -t a < "/proc/$cli/cmdline" || return 1
      [[ ${#a[@]} = 3 && ${a[2]} = start && ( ${a[1]} = /usr/local/sbin/unraid-api || ${a[1]} = /usr/local/bin/unraid-api ) ]] || return 1
      jq -es 'map(select(.event=="api-start" or .event=="api-stop" or .event=="activation-failed"))|last|.event=="api-start" and .code=="PRIMARY" and .programVersion=="2026.12.07"' "$base/logs/lifecycle.log" >/dev/null || return 1
    }
    echo 'Checking the blocked Bridge job...'
    original=$(target) || fail "No verified stale Bridge start command"
    ref=${original##* }
    [[ $ref =~ ^[0-9]+:[0-9]+$ ]] || fail "Missing process identity"
    sleep 1
    current=$(target) && [[ $current = "$original" ]] || fail "Job changed"
    echo 'Cancelling the stalled API start command and waiting for rollback...'
    /bin/kill -s TERM "$ref"
    if ! flock -w 15 9 9<"$lock"; then
      if current=$(target) && [[ $current = "$original" ]]; then
        echo 'The same start command is still stuck. Stopping it now.'
        /bin/kill -s KILL "$ref"
      fi
      flock -w 120 9 9<"$lock" || fail "Lock still held"
    fi
    [[ $(cat "$run/activation-job") = "$job" && -r "$dir/worker.log" ]] || fail "Job changed"
    if grep -q 'Recovery incomplete:' "$dir/worker.log"; then fail "Rollback incomplete"
    else [[ $? = 1 ]] || fail "Could not check rollback"; fi
  fi
  verify || fail "Bridge files changed"
  bash "$tmp" --standalone
) 2>&1
