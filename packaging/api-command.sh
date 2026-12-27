#!/bin/bash
# Sourced by activation and repair. A detached daemon is outside the CLI
# group. Never signal the controller, supervisor, or an existing service.
api_timeout=''
run_api() {
  local action="$1" limit=120 result=0
  api_timeout=''
  case "$action" in
    stop) limit=60 ;;
    plugins) action=install ;;
    start) ;;
    *) return 1 ;;
  esac
  # End the whole foreground group at the deadline. A TERM-only timeout can
  # leave a nested command writing while rollback is restoring registration.
  # Normalize CLI failures inside the group so a CLI exit of 124 or 137
  # cannot be mistaken for our deadline. Do not pass either lifecycle lock.
  timeout -s KILL "$limit" /bin/sh -c '"$@" || exit 1' bridge-api unraid-api "$@" 8>&- 9>&- || result=$?
  case "$result" in
    0) return 0 ;;
    124 | 137)
      api_timeout="$action"
      audit "api-$action" TIMEOUT
      echo "Bridge: unraid-api $action timed out after ${limit}s" >&2
      if [ "$action" = start ]; then
        # A running service can outlive its hung CLI. The caller must check
        # the actual API state before committing or declaring recovery.
        return 0
      fi
      return 124
      ;;
    *) return 1 ;;
  esac
}

recover_api() {
  local directory="$1"
  # A stalled stop may have left a working API. An already started API
  # does not need another restart just because Bridge failed to load.
  if [ -n "$api_timeout" ] && node "$directory/api-runtime.mjs" ready; then
    return 0
  fi
  audit api-start ROLLBACK
  run_api start || return 1
  if [ "$api_timeout" = start ]; then
    node "$directory/api-runtime.mjs" ready || return 1
  fi
}
