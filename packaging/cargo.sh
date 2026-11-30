#!/bin/sh
set -eu

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
separator=$(printf '\037')
flags=${CARGO_ENCODED_RUSTFLAGS:-}
if [ -z "$flags" ]; then
    set -f
    for flag in ${RUSTFLAGS:-}; do
        flags="${flags:+$flags$separator}$flag"
    done
    set +f
fi
flags="${flags:+$flags$separator}--remap-path-prefix=$source_dir=/usr/src/vpn-rdp-gnome"
flags="$flags$separator--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/usr/src/rust-crates"

CARGO_ENCODED_RUSTFLAGS="$flags" exec cargo "$@"
