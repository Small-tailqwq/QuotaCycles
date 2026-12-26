#!/bin/bash
# Offline tests with temporary homes, fake credentials and synthetic usage data.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/macos-env.sh

"$BLOOD" test
"$BLOOD" lint
mkdir -p target/tests
cc=(xcrun clang -std=c23 -Wall -Wextra -Werror -O2)
"${cc[@]}" macOS/tests/sqlite_test.c ffi/macos_sqlite.c -lsqlite3 -o target/tests/sqlite
"${cc[@]}" -fobjc-arc macOS/tests/tray_tests.m -framework AppKit -o target/tests/tray
"${cc[@]}" -fobjc-arc macOS/tests/http_tests.m -framework Foundation -framework CFNetwork -lcurl -o target/tests/http
"${cc[@]}" -fobjc-arc macOS/tests/platform_tests.m -framework Foundation -framework Security -framework LocalAuthentication -o target/tests/platform
target/tests/sqlite
target/tests/http
target/tests/platform
target/tests/tray

"$BLOOD" build hemoquota.main --dev -o target/tests/HemoQuota
python3 macOS/tests/logs_test.py target/tests/HemoQuota

if [[ "${1:-}" == --gui ]]; then
    "${cc[@]}" -fobjc-arc macOS/tests/live_tests.m -framework Foundation -framework CoreServices -o target/tests/live
    target/tests/live
    target/tests/tray --appkit --demo --track
    target/tests/HemoQuota --demo --lang en --height 1630 --headless-render target/tests/demo.png
    target/tests/HemoQuota --demo --lang zh --view settings --headless-render target/tests/settings.png
    target/tests/HemoQuota --demo --lang en --view hud --headless-render target/tests/hud.png
    target/tests/HemoQuota --demo-pins --lang en --height 1640 --headless-render target/tests/pins.png
    target/tests/HemoQuota --demo-pins --demo-usd --lang zh --width 440 --headless-render target/tests/pins-usd.png
    target/tests/HemoQuota --demo-live-pins --lang en --height 1660 --headless-render target/tests/live-pins.png
    for view in demo settings hud pins pins-usd live-pins; do test -s "target/tests/$view.png"; done
fi
echo "Mac tests passed"
