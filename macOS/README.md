# HemoQuota for Mac

This community port of [HemoQuota 2.1.0](https://github.com/Small-tailqwq/HemoQuota/tree/923ab28ca021a555a24e2d3f3c7399437ea2ec7e) runs on **macOS 15 or later** on Apple silicon and Intel Macs with Metal. The app is self-contained. The original Blood code still draws the dashboard, rings, charts and mini HUD and computes the estimates.

## Get started

1. If you have the ZIP, double-click it to extract **HemoQuota.app**. You can move the app to Applications or open it where it is. The local build is ad-hoc signed and has not been notarized by Apple. A downloaded copy may be blocked by Gatekeeper. You can also build the app locally from this source.
2. Double-click the app. The first launch starts a local log scan and opens the dashboard. The initial language follows the Mac's preferred language, with English as the fallback. Change it using **ZH** or **EN**.
3. Click the blood drop in the menu bar to show or hide the dashboard. Closing the live window leaves the menu item running. Subsequent launches can start with the dashboard hidden. **Control-click** or **right-click** the drop for settings, refresh, Codex API USD, mini HUD, Keychain access and quit.
4. Drag the drop on the left of the mini HUD to move it. Click the numbers to open the dashboard. Use **⌘,** for settings, **⌘R** to refresh, **⌘W** to close the dashboard and **⌘Q** to quit.

**Strict Local Proxy** is the default. Without a supported local proxy, HemoQuota can still show data found in local logs and caches. To permit direct connections to the providers, choose **Settings → Auto / Direct**. To use an existing Keychain login, Control-click the menu bar drop, enable **Use Keychain Logins**, then click **Refresh** if necessary. macOS may ask for access. Sign in or renew expired credentials in the provider's own app.

Codex credits and API USD are estimates. Dollar values compare usage at API rates and have no cash value. Missing observations, multiple devices and changes of account can affect the estimates. No current quota window means HemoQuota has no usable percentage for that period.

## Live Codex estimates

1. On the dashboard choose **7d** or **5h** if both are available. Click **Pin start** at the remaining percentage you want to measure from.
2. Use Codex on this Mac. Once both local spending and the quota percentage change, **Live estimate** appears automatically. Each fresh reading recalculates capacity from the same starting point. The dashboard, mini HUD and current history row use the live value.
3. **Pin end** is optional. It locks the rate and estimated full allowance currently on screen. The estimated amount left continues to follow the quota meter. You can also keep measuring until the window resets.
4. **Use auto** returns to the original calculation without discarding a locked pair. **Use pins** turns it back on. **Clear** removes the selected measurement so you can start again.

While a pin is open, macOS file notifications trigger incremental checks of Codex session logs. A new reading normally appears within a few seconds of the log update. This check makes no network or Keychain requests. Normal provider cooldowns and the periodic refresh still apply. If spending arrives before the next quota reading, the last matched estimate stays on screen. Before the first drop there is no interval estimate.

For example, if the quota moves from 80% to 75% while local spending increases by 500 credits, estimated capacity is 10,000 credits. At 70% with 1,200 credits spent since the same start, capacity rises to 12,000 credits. Lock it there and at 60% the estimate is still 12,000 credits with 7,200 left. **API USD** uses the cost change over the same interval.

Aim for at least five percentage points to reduce rounding error. ChatGPT, Skydive or other devices using the same allowance during the measurement can skew it. Earlier usage does not enter the calculation. A new cycle, account or plan invalidates the affected pair. Historical learning stays independent.

A late Fast tag can change the price of an earlier turn. For an open pin, HemoQuota checks the API-equivalent cost of work preceding the start. If it still matches, the app corrects that baseline too, so work before the start stays out of the interval. Locked estimates stay fixed.

The start and any locked endpoint persist locally in `codex-pins.json` beside the ledger. The live endpoint is calculated in memory. An open measurement resumes after restart, including an open pin saved by the earlier Mac build. The file holds only an opaque profile key, observation/reset times, meter values, local totals and the enabled state. **Reset Cache** clears both windows. Demo pins are temporary.

## Data and privacy

- **Codex** uses `~/.codex` or `CODEX_HOME` for JSONL and Zstandard sessions, configuration, auth, SQLite speed tags and optional Skydive activity. It can query ChatGPT for usage and reset credits.
- **Claude Code** uses `~/.claude/projects` or the projects directory under `CLAUDE_CONFIG_DIR`. A valid `~/Library/Application Support/WhereMyTokens/live-session.json` takes priority over OAuth. The bridge must be fresh within five minutes.
- **Antigravity** uses `~/.gemini/antigravity` or the corresponding directory under `GEMINI_CLI_HOME`. It reads daemon descriptors and agy-powertools caches. Its RPC only connects to 127.0.0.1. Support depends on the local daemon or cache format.
- **Authentication** uses local CLI files when available. Keychain lookup is off by default. The optional read-only integration recognizes the [Codex CLI direct keyring convention](https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/storage.rs) and [Claude Code service and profile conventions](https://github.com/vercel/ai/issues/26296). Newer or managed credential stores may differ. Automatic lookups request noninteractive access. The app never writes provider credentials. Set `HEMOQUOTA_NO_KEYCHAIN=1` to disable lookups for a process.
- **Routing** uses the system proxy configuration. Strict mode accepts explicit loopback HTTP CONNECT or SOCKS proxies and skips automatic proxy scripts. Auto mode permits system proxy discovery, including PAC, and direct access. Provider requests use HTTPS with an endpoint allowlist and redirects disabled. Logs stay local.
- **Storage** is under `~/Library/Application Support/HemoQuota/`. The app stores preferences in `config.json`, local indexes and the last snapshot in `ledger.bin`, and the Codex unit in `codex-unit.txt`. The Keychain switch and HUD position use macOS preferences. To disable a source, quit, then set `codex_enabled`, `claude_enabled` or `antigravity_enabled` to `false` in the JSON config. Reset Cache rebuilds the usage index. It does not delete provider logs.
- A Finder launch uses the normal Mac home directory. Launch the executable from a terminal if you need custom CLI home variables exported by your shell. Avoid posting raw logs, diagnostics, credentials, or the ledger publicly.

## Build and test

[GitHub Actions](https://github.com/Small-tailqwq/HemoQuota/actions/workflows/macos.yml) runs the offline suite on Apple silicon and builds a universal ZIP. Both Apple silicon and Intel runners extract the same archive, verify both slices and the ad-hoc signature, and run the packaged executable against synthetic logs. Download **HemoQuota-macOS-universal.zip** from a successful run within 14 days. GUI checks run separately on a Mac with a graphical session.

Pushes and pull requests use macOS 26 on Apple silicon and macOS 15 on Intel. If the default build runner is busy, choose **Run workflow → Apple silicon runner → macos-15** to run on a different image.

For a local build, use an Apple silicon Mac with macOS 15+ and Xcode Command Line Tools 16.3+ including Git and Clang. Run from the repository root.

```sh
./scripts/build-macos.sh
./scripts/verify-macos.sh
./scripts/test-macos.sh --gui
```

The scripts accept `BLOOD=/absolute/path/to/blood`. Otherwise they look for Blood 0.0.23 on PATH, then download the [pinned arm64 compiler](https://github.com/anomalyco/blood/releases/tag/v0.0.23) under `target/` and verify its SHA-256 before extraction. Blood verifies the dependencies in `package.lock`. The first build needs network access unless the compiler and dependency cache are already present. No Homebrew or separate runtime is required.

The build emits `target/HemoQuota.app` and `target/HemoQuota-macOS-universal.zip`. Pass `arm64` or `x86_64` to build a single architecture. Both release slices use `--strip-blame` to avoid the Intel backend's source-location relocation issue. Set `SIGN_IDENTITY` explicitly to use your own signing identity. The script does not submit anything for notarization.

The test runner uses Python 3.9+ for synthetic log and ledger fixtures. Omit `--gui` to skip the AppKit session and Metal render checks. The transport tests use mocked responses and local socket pairs. The Keychain tests substitute an in-memory lookup.

### Try a demo without scanning local usage

```sh
app=target/HemoQuota.app/Contents/MacOS/HemoQuota
"$app" --demo --lang en
"$app" --demo-live-pins --lang en
"$app" --demo-pins --lang en
"$app" --demo --view hud --lang zh
"$app" --demo-usd --headless-render target/dashboard.png --height 1540
"$app" --help
```

Use `--bench-scan DIR` for a read-only cold and warm Codex scan. The separate `--dump-live-summary` option runs a real refresh with the normal login, routing and cache rules. Its output can include provider and masked account information.

## Port notes

The macOS link section in `package.blood` selects the native implementations under `ffi/macos_*`. Windows continues to use Win32. AppKit provides the status item and callbacks, Blood uses Metal and CoreText, SQLite opens the existing databases read-only, and system libcurl uses CFNetwork proxy information. The app reads version 4 and 5 ledgers and saves version 5 with per-turn speed information. The accompanying tests cover both incomplete writes and rewritten or compressed session files.

HemoQuota is distributed under the [MIT license](../LICENSE). The app includes the [Blood license](licenses/Blood/LICENSE) and [third-party notices](licenses/Blood/THIRD-PARTY-NOTICES.md). The macOS port was contributed by the community. HemoQuota is independent of the supported providers.

## 中文快速上手

支持 macOS 15 及以上版本，通用应用同时支持 Apple 芯片和 Intel 芯片。解压后打开 **HemoQuota.app**。首次启动会扫描本机日志并打开仪表盘，之后可在菜单栏点按血滴图标。按住 Control 点按图标或右键点按，可打开设置、切换迷你悬浮条、启用钥匙串登录信息或退出。拖移悬浮条左侧的血滴可以调整位置。

默认仅使用本机回环代理访问外部额度接口。如需允许直连，可在设置里选择「自动代理 / 直连」。钥匙串读取默认关闭，启用后 macOS 可能询问权限。配置和账本位于 `~/Library/Application Support/HemoQuota/`。本地构建使用临时签名，未经 Apple 公证。可在项目根目录运行 `./scripts/build-macos.sh` 自行构建。


**实时估算**　选择 7 天或 5 小时窗口，点按「标记起点」后仅在本机使用 Codex。剩余额度下降并记录到新的本机用量后，估算会从同一个起点自动更新。可随时点按「标记终点」锁定当前估算满额，剩余估算仍会跟随额度百分比变化。也可以一直保留起点。相差至少 5 个百分点可减小取整误差。「改用自动」会保留已锁定的标记，「清除」会移除当前窗口的标记。重启后可继续测量。更换账号或套餐、进入新周期时，对应标记失效。
