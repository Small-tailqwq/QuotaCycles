#!/bin/bash
# Shared by the build and test scripts. Source from the repository root.
set -euo pipefail
if [[ "$(uname -s)" != Darwin ]]; then
    echo "This build requires a Mac with Apple's command line tools." >&2
    exit 1
fi
export MACOSX_DEPLOYMENT_TARGET=15.0
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
mkdir -p target
distribution="$PWD/target/blood-0.0.23"

hemoquota_unpack_blood() {
    local archive="blood-0.0.23-macos-arm64.tar.gz"
    local digest="f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355"
    if [[ ! -f "target/$archive" ]]; then
        curl --fail --show-error --location --retry 3 --proto '=https' \
            "https://github.com/anomalyco/blood/releases/download/v0.0.23/$archive" -o "target/$archive.part"
        mv "target/$archive.part" "target/$archive"
    fi
    printf '%s  %s\n' "$digest" "target/$archive" | shasum -a 256 -c -
    mkdir -p "$distribution"
    tar -xzf "target/$archive" -C "$distribution"
}

# Use a local, pinned toolchain if one isn't already installed.
if [[ -z "${BLOOD:-}" ]]; then
    if command -v blood >/dev/null && [[ "$(blood version)" == "blood 0.0.23 "* ]]; then
        BLOOD="$(command -v blood)"
    else
        if [[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ]]; then
            echo "The published Blood 0.0.23 compiler requires Apple silicon. Use the universal app on Intel." >&2
            exit 1
        fi
        [[ -x "$distribution/blood" ]] || hemoquota_unpack_blood
        BLOOD="$distribution/blood"
    fi
fi
if [[ "$("$BLOOD" version)" != "blood 0.0.23 "* ]]; then
    echo "Set BLOOD to the path of the Blood 0.0.23 compiler." >&2
    exit 1
fi
"$BLOOD" pkg fetch --offline 2>/dev/null || "$BLOOD" pkg fetch
"$BLOOD" check
