#!/bin/bash
# Exercise the app users extract, including the signature and executable bit.
set -euo pipefail
cd "$(dirname "$0")/.."
arch="$(uname -m)"
if [[ "$arch" != "${1:-$arch}" ]]; then
    echo "Expected $1, running on $arch" >&2
    exit 1
fi

zip=target/HemoQuota-macOS-universal.zip
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
ditto -x -k "$zip" "$tmp"
app="$tmp/HemoQuota.app"
bin="$app/Contents/MacOS/HemoQuota"
test -x "$bin"
xcrun lipo -info "$bin"
# Some Xcode versions treat a second architecture as another input file.
for cpu in arm64 x86_64; do xcrun lipo "$bin" -verify_arch "$cpu"; done
codesign --verify --deep --strict --all-architectures --verbose=2 "$app"
echo "Testing $arch on macOS $(sw_vers -productVersion)"
"$bin" --version
python3 macOS/tests/logs_test.py "$bin"
shasum -a 256 "$zip"
