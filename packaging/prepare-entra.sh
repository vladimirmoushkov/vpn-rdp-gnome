#!/bin/sh
set -eu

archive=$1
dest=$2
packaging=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
upstream=FreeRDP-3.33.1
checksum=6b6da1e7217f924b033da6896e70eb4c4a447c3900d03c0d10179062f0a7d495

printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status
mkdir -p "$dest"
tar -xzf "$archive" -C "$dest" --strip-components=1 \
    "$upstream/LICENSE" "$upstream/client/common/xdg-aad-helper"
patch --forward -d "$dest/client/common/xdg-aad-helper" -p1 < "$packaging/entra-helper.patch"
