#!/bin/sh
set -eu
case $#:${1-} in
    0:|1:local|1:host) ;;
    *) echo "Usage: sh test/linux/run.sh [local|host]" >&2; exit 2 ;;
esac
node=$(command -v node)
cd "$(dirname "$0")/../.."
base=$(pwd -P)
d=$(mktemp -d /tmp/observe.XXXXXXXX)
printf 'Evidence %s\n' "$d"
env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$d" TMPDIR="$d" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null /bin/sh -eu -c '
    cd "$1"
    umask 077
    uname -rm
    "$2" --version
    cc -dumpfullversion
    git --version
    cc -Wall -Wextra -Werror -O2 test/linux/actor.c -o "$3/actor"
    build=$(sh apps/linux/build.sh)
    echo "build $build"
    broken=$(mktemp -d apps/linux/build/XXXXXXXX)
    sed "s/if (enable_reaping() < 0)/if (0)/" apps/linux/observe.c > "$broken/negative.c"
    cc -Wall -Wextra -Werror -Wno-unused-function -O2 "$broken/negative.c" -o "$broken/observe"
    hash=$(sha256sum "$broken/observe")
    cd "$3"
    exec python3 -I "$1/test/linux/reap.py" "$2" "$1/scripts/check-linux-observer.ts" "$build" "${broken##*/} ${hash%% *}" "$4"
' replay "$base" "$node" "$d" "${1:-local}" >"$d/replay.log" 2>&1 || { cat "$d/replay.log"; exit 1; }
cat "$d/replay.log"
if [ "${1:-local}" = host ]; then
    test "$(wc -l < "$d/bwrap.file")" -eq 2
fi
