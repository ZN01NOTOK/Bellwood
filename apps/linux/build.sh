#!/bin/sh
set -eu
PATH=/usr/bin:/bin
export PATH
cd "$(dirname "$0")"
test "$(uname -sm)" = "Linux x86_64"
umask 077
test ! -L build && test ! -L observe.c || exit 1
mkdir -p build
dir=$(mktemp -d build/XXXXXXXX)
env -i PATH="$PATH" TMPDIR="$(pwd -P)/$dir" /usr/bin/cc -std=c11 -Wall -Wextra -Werror -O2 \
    -D_FORTIFY_SOURCE=2 -fstack-protector-strong -fPIE -pie -Wl,-z,relro,-z,now \
    observe.c -o "$dir/observe"
hash=$(sha256sum "$dir/observe")
printf '%s %s\n' "${dir##*/}" "${hash%% *}"
