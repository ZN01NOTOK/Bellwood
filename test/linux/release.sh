#!/bin/sh
set -eu
case $#:${1-} in
  0:|1:local|1:host|1:graph|1:graph-host) ;;
  *) echo "Usage: sh test/linux/release.sh [local|host|graph|graph-host]" >&2; exit 2 ;;
esac
node=$(command -v node)
cd "$(dirname "$0")/../.."
d=$(mktemp -d /tmp/release.XXXXXXXX)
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
  exec python3 -I test/linux/reap.py dispatch "$1" --import ./scripts/linux-resource-fixture.ts scripts/check-linux-release.ts "$2" "$build" "$3"
' dispatch "$node" "$d" "${1:-local}" >"$d/replay.log" 2>&1 || { cat "$d/replay.log"; exit 1; }
cat "$d/replay.log"
