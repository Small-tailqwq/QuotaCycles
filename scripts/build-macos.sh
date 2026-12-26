#!/bin/bash
# Build a standalone, signed macOS application. No package manager is needed.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/macos-env.sh
archs="${1:-universal}"
case "$archs" in
    universal) slices=(arm64 x86_64) ;;
    arm64|x86_64) slices=("$archs") ;;
    *) echo 'Usage: scripts/build-macos.sh [universal|arm64|x86_64]' >&2; exit 2 ;;
esac
objects=()
for cpu in "${slices[@]}"; do
    triple=macos-arm64
    [[ "$cpu" == x86_64 ]] && triple=macos-x64
    # 0.0.23's x86_64 Mach-O backend can't relocate the debug blame tables.
    # Omit those tables in both slices to keep the release builds consistent.
    "$BLOOD" build hemoquota.main --target "$triple" --release --strip-blame -o "target/HemoQuota-$cpu"
    objects+=("target/HemoQuota-$cpu")
done

app=target/HemoQuota.app
bin="$app/Contents/MacOS/HemoQuota"
resources="$app/Contents/Resources"
mkdir -p "$resources/Licenses" "$app/Contents/MacOS" target/HemoQuota.iconset
cp macOS/Info.plist "$app/Contents/Info.plist"
cp LICENSE "$resources/Licenses/HemoQuota.txt"
# Ship the unchanged license texts from the pinned compiler distribution.
notices="$(dirname "$(realpath "$(command -v "$BLOOD")")")"
for name in LICENSE THIRD-PARTY-NOTICES.md UNICODE-LICENSE.txt; do
    if [[ ! -f "$notices/$name" ]]; then
        hemoquota_unpack_blood
        notices="$distribution"
        break
    fi
done
mkdir -p "$resources/Licenses/Blood"
cp "$notices"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} "$resources/Licenses/Blood/"
plutil -lint "$app/Contents/Info.plist"
xcrun clang -std=c23 -fobjc-arc -framework AppKit macOS/icon.m -o target/icon
target/icon target/HemoQuota.iconset
iconutil -c icns -o "$resources/HemoQuota.icns" target/HemoQuota.iconset

xcrun lipo -create "${objects[@]}" -output "$bin"
chmod 755 "$bin"
for cpu in "${slices[@]}"; do xcrun lipo "$bin" -verify_arch "$cpu"; done
if [[ -n "${SIGN_IDENTITY:-}" ]]; then
    codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$app"
else
    codesign --force --timestamp=none --sign - "$app"
fi
codesign --verify --strict --deep --verbose=2 "$app"
ditto -c -k --keepParent --norsrc "$app" "target/HemoQuota-macOS-$archs.zip"
echo "Built $app and target/HemoQuota-macOS-$archs.zip"
