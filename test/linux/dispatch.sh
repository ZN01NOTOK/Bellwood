#!/bin/sh
set -eu
case $#:${1-} in
  0:|1:local|1:host) ;;
  *) echo "Usage: sh test/linux/dispatch.sh [local|host]" >&2; exit 2 ;;
esac
node=$(command -v node)
cd "$(dirname "$0")/../.."
d=$(mktemp -d /tmp/dispatch.XXXXXXXX)
echo "Evidence $d"
env -i PATH="$(dirname "$node"):/usr/bin:/bin" LC_ALL=C HOME="$d" TMPDIR="$d" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false /bin/sh -eu -c '
  umask 077
  uname -rm
  git --version
  "$1" --version
  cc -Wall -Wextra -Werror -O2 test/linux/actor.c -o "$2/actor"
  build=$(sh apps/linux/build.sh)
  echo "build $build"
  exec python3 -I test/linux/reap.py dispatch "$1" scripts/check-linux-dispatch.ts "$2" "$build" "$3"
' dispatch "$node" "$d" "${1:-local}" >"$d/replay.log" 2>&1 || { cat "$d/replay.log"; exit 1; }
cat "$d/replay.log"
if [ "${1:-local}" = host ]; then
  test "$(grep -c '"withModel":false,"phase":"sealed"' "$d/replay.log")" -eq 1
  test "$(grep -c '"withModel":true,"phase":"sealed"' "$d/replay.log")" -eq 1
fi
