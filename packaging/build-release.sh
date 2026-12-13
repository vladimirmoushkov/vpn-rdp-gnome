#!/bin/bash
set -euo pipefail

if [[ $# != 2 ]]; then
    echo "Usage: bash packaging/build-release.sh {arch|fedora|ubuntu} OUTPUT_DIRECTORY" >&2
    exit 2
fi

distro=$1
case "$distro" in
    arch) image='archlinux@sha256:949ecb1661609ab7e8f6854ba03efd62792e7a796313738e94b040c095c20d91' ;;
    fedora) image='registry.fedoraproject.org/fedora@sha256:9a25fbd290b867469a9da1ba235b81a41fdde57e007532efb25c34ccde0442ed' ;;
    ubuntu) image='ubuntu@sha256:29ac5e68db830ab61b7d77c1ffdb78c73f0631de88a5d77bf4399868f64f38dd' ;;
    *) echo "Unknown package target: $distro" >&2; exit 2 ;;
esac

repo=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
version=$(git -C "$repo" show HEAD:Cargo.toml | sed -n 's/^version = "\([0-9.]*\)"$/\1/p')
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p -- "$2"
output=$(cd -- "$2" && pwd -P)
git -C "$repo" archive --format=tar.gz --prefix="vpn-rdp-gnome-$version/" HEAD > "$scratch/source.tar.gz"
chmod 0644 "$scratch/source.tar.gz"

docker run --rm -i --platform=linux/amd64 \
    --mount "type=bind,source=$scratch/source.tar.gz,target=/source.tar.gz,readonly" \
    --mount "type=bind,source=$output,target=/out" \
    "$image" bash -s -- "$distro" "$version" "$(id -u)" "$(id -g)" <<'CONTAINER'
set -euo pipefail
distro=$1 version=$2 output_uid=$3 output_gid=$4

case "$distro" in
    arch)
        pacman -Syu --noconfirm --needed rust glib2 desktop-file-utils openssl python
        ;;
    fedora)
        dnf -y install cargo gcc glib2-devel desktop-file-utils iproute openssl patch python3 \
            tar gzip rpm-build redhat-rpm-config shadow-utils util-linux
        ;;
    ubuntu)
        apt-get update
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            build-essential ca-certificates cargo curl debhelper desktop-file-utils \
            iproute2 libglib2.0-bin openssl patch python3
        ;;
esac

mkdir -p /build
useradd -m -d /build/builder -s /bin/bash builder
tar -xzf /source.tar.gz -C /build
source=/build/vpn-rdp-gnome-$version
chown -R builder:builder "$source"
cd "$source"

case "$distro" in
    arch)
        # The package declares runtime dependencies. This clean build installs build and check tools only.
        runuser -u builder -- env 'PACKAGER=VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com>' \
            makepkg --nodeps --noconfirm
        packages=(vpn-rdp-gnome-*.pkg.tar.zst)
        bsdtar -xOf "${packages[0]}" usr/bin/vpn-rdp-gnome > /build/package-binary
        if LC_ALL=C grep -aEq '/build/(builder|vpn-rdp-gnome-)' /build/package-binary; then
            echo "The Arch executable contains an unremapped build path." >&2
            exit 1
        fi
        ;;
    fedora)
        rpm_dir=/build/builder/rpmbuild
        install -d -o builder -g builder "$rpm_dir" "$rpm_dir/SOURCES"
        install -m 0644 /source.tar.gz "$rpm_dir/SOURCES/vpn-rdp-gnome-$version.tar.gz"
        curl -fsSL https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/3.33.1 \
            -o "$rpm_dir/SOURCES/freerdp-3.33.1.tar.gz"
        runuser -u builder -- rpmbuild -bb --define "_topdir $rpm_dir" packaging/vpn-rdp-gnome.spec
        packages=("$rpm_dir"/RPMS/x86_64/vpn-rdp-gnome-*.rpm)
        ;;
    ubuntu)
        curl -fsSL https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/3.33.1 \
            -o freerdp-3.33.1.tar.gz
        chown builder:builder /build
        runuser -u builder -- dpkg-buildpackage -b -us -uc
        packages=(/build/vpn-rdp-gnome_*_amd64.deb)
        ;;
esac

[[ ${#packages[@]} == 1 && -f "${packages[0]}" ]]
filename=${packages[0]##*/}
filename=${filename//\~/.}
install -m 0644 -o "$output_uid" -g "$output_gid" "${packages[0]}" "/out/$filename"
CONTAINER
