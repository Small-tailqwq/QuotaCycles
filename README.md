# HemoQuota

在 Windows 托盘或 macOS 菜单栏查看 Codex、Claude Code 和 Antigravity 的剩余额度、用量与重置时间。HemoQuota 是 QuotaCycles 的 Blood 原生重写版。Windows 默认使用 Win32 位图和 DirectWrite，macOS 使用 AppKit、Metal 和 CoreText。

[macOS 15+ 使用与构建说明](macOS/README.md#中文快速上手) · 支持 Apple 芯片和 Intel 处理器。以下安装步骤适用于 Windows。

[下载 Windows x64 版](https://github.com/Small-tailqwq/HemoQuota/releases/latest) · [旧版 QuotaCycles v1.2.0](https://github.com/Small-tailqwq/HemoQuota/releases/tag/v1.2.0) · [许可](LICENSE)

> `main` 分支已加入 macOS 支持和双点估算，修复了 Fast 用量统计并降低了 Windows 托盘内存占用。已发布的 `v2.1.0` 不包含这些改动，可[从源码构建](#从源码构建)。

## 开始使用

1. 下载 Windows x64 压缩包，解压后运行 HemoQuota.exe。首次启动会扫描本机日志。
2. 单击系统托盘的血滴图标打开主窗口。如果找不到，请展开任务栏隐藏图标。
3. 右键可显示悬浮条、立即刷新或退出。主窗口的关闭按钮会将程序收回托盘。菜单语言跟随界面语言。

从旧版升级时请先退出 QuotaCycles。HemoQuota 使用独立的 `%APPDATA%\HemoQuota` 目录，保留旧版数据。直接运行 `HemoQuota.exe --view dashboard` 可在启动时打开主窗口。

<p align="center"><img src="assets/hud.png" width="320" alt="迷你悬浮条演示"></p>

## 如何理解数字

| 数据源 | 显示内容 |
| --- | --- |
| Codex | 官方窗口和本地日志、按账号和模型分组的周期估算、缓存节省与消耗趋势。周期表最多显示最近 6 期。 |
| Claude Code | 5 小时和 7 天的官方使用比例、本地 Token、API 费用估值、预计耗尽时间和重置倒计时。 |
| Antigravity | 通过本机服务查询额度分组，设置中可切换第三方模型。 |
| Skydive | 按本机活动记录估算共享额度占用。 |

### Codex 的额度估算

Codex 的计价单位在中文界面称为「C 点」，英文界面沿用 Credits。剩余百分比表示整个窗口的可用额度。

在 5 小时或 7 天窗口点「标记起点」，只用这台设备上的 Codex。剩余百分比下降且本机用量增加后，应用会按这段时间的变化估算满额。点「标记终点」可锁定估算，点「改用自动」可恢复自动估算。标记保存在应用数据目录的 `codex-pins.json` 中。两个窗口独立保存，更换账号、套餐或开始新周期后需要重新标记。Windows 随定时或手动刷新更新，macOS 在测量期间还会监听本机日志变化。

- Fast（极速）的原始 Token 数不变。个人套餐按请求把 C 点乘 2，Team / Business 按 1 倍。缓存读取只计一次，推理 Token 已包含在输出中。API 等价美元按模型和实际 Token 计算，不乘 C 点倍率。
- 速度标签可能比用量晚到。HemoQuota 会按会话和轮次补算，24 小时内用过多个已知档位时显示「混合档位」。缺失或冲突的速度按 1 倍估算，界面会提示。
- 本期净消耗低于 5% 时，如果当前账号、套餐和主力模型至少有两期有效历史，7 天窗口用最近最多 6 个有效周期的均值作为「历史参考」。预计剩余为历史均值减去本期已用量。历史参考不会作为新样本重复计入。
- 净消耗达到 5% 后改用本期用量除以净消耗比例估算满额。缺少可靠样本时会提示校准中。
- 在主窗口顶部或托盘右键菜单切换「API 等价美元」。仅 Codex 改用 API 费用估值，Claude 和 Antigravity 不受影响。按模型、输入、缓存与输出 Token 分别计价，历史满额逐期重算。美元估值供比较使用，不是可用现金余额。
- 单位偏好保存在 `%APPDATA%\HemoQuota\codex-unit.txt`。

<details>
<summary>查看 Codex API 等价美元演示</summary>

<img src="assets/codex-usd.png" width="540" alt="Codex 美元模式的周期估值、趋势与模型分布">

</details>

### Claude 预测

- 优先读取有效的 WhereMyTokens 实时桥接文件，或使用本机 Claude Code 的 OAuth 授权。授权过期时请在 Claude Code 重新登录，再刷新 HemoQuota。
- 当官方用量达到 5% 且有有效重置时间时，按本周期起点至官方采样时刻的本机 API 费用估值除以已用比例，推算满额及剩余。美元金额仅供比较消耗量，多设备使用、切换账号或缺失日志会影响精度。
- 当周期已过至少 5 分钟且用量达到 5% 时，按当前周期的平均速度估算剩余时长。若重置更早，显示“先重置”。缺少官方数据时仅显示本机统计。
- 滚动估值覆盖最近 5 小时或 7 天，可能跨越官方重置点。

<details>
<summary>查看仪表盘演示</summary>

<img src="assets/dashboard.png" width="540" alt="Codex 账号学习与 Claude 周期额度演示">

</details>

## 数据和网络

升级时会自动读取 v4 账本，并保存含轮次索引的 v5 账本。若本机仍有 `%APPDATA%\QuotaCycles\usage-index.sqlite`，应用只读查询旧版加速档位，按日志来源、秒级时间、模型和输入、缓存、输出 Token 数唯一匹配。不会把旧版用量再加一次。

应用读取本机登录信息及用量日志，通过服务商接口或本机服务查询额度。默认仅使用本机回环代理访问外部额度接口。设置中的自动代理模式可能直连。配置和账本保存在 `%APPDATA%\HemoQuota`。请勿将这些文件、凭据或未脱敏的诊断输出放进公开 Issue。

## 内存与刷新

纯托盘模式只保留托盘图标、统计摘要和后台任务。打开主窗口或悬浮条才创建对应的绘图资源，关闭后释放。重新打开主窗口时恢复本次运行中的位置、尺寸和滚动位置。

后台每分钟检查本地用量。完整账本保存成功后，程序通过只读文件映射保留日志索引，下次刷新再展开。保存失败或只能写入精简账本时，程序会保留内存中的索引。首次扫描和定时刷新时，内存会短暂升高。

## 从源码构建

macOS 请参阅[构建与测试](macOS/README.md#build-and-test)。

Windows 构建需要 Windows x64、PowerShell 7、Blood 0.0.23、LLVM 23、MSVC C++ Build Tools 和 Windows SDK。将 Blood 和 LLVM 加入 PATH，或将 LLVM_BIN 指向 LLVM 的 bin 目录。

```powershell
. ./scripts/env.ps1
blood test
blood lint
./scripts/build.ps1 -GuiSubsystem
# 可选的离线集成测试需要 Python 3.9+
python macOS/tests/logs_test.py ./target/HemoQuota.exe
./target/HemoQuota.exe --demo
```

构建脚本会运行 `blood check`，并在独立构建目录为锁定版本的 Blood UI 选择轻量绘图实现。原始依赖缓存保持不变。需要原版 Direct3D 12 渲染器时，可用 `./scripts/build.ps1 -GuiSubsystem -D3D12`。直接运行 `blood build` 使用上游渲染器，也会跳过图标和应用清单处理。

演示模式使用示例数据。可用以下命令导出演示图或测试指定目录的扫描速度。

```powershell
./target/HemoQuota.exe --headless-render dashboard.png --demo --lang zh --width 540 --height 1220
./target/HemoQuota.exe --bench-scan 'C:\path\to\sessions'
```

## 来源

本项目由 [Small-tailqwq](https://github.com/Small-tailqwq) 独立维护，源自 [jeongwookie/WhereMyTokens](https://github.com/jeongwookie/WhereMyTokens/tree/b858239e5fbea1a2164b8dcc1d5195ad16dc360e)。采用 [MIT 许可](LICENSE)。与上述服务商无官方关联。

## 复测内存

在 Windows x64 上执行以下命令。可省略 `-BaselinePath` 单独测当前构建。

```powershell
./scripts/measure-memory.ps1 -BaselinePath 'C:\path\to\old\HemoQuota.exe' -SecondsPerView 135 -CsvPath ./target/memory.csv
```

脚本依次启动每个版本，分别测试纯托盘、主窗口和关闭回托盘。它会复制当前配置与账本到临时目录，读取真实日志，沿用原有代理和额度查询设置。测量期间请勿操作测试实例。结束后脚本关闭自己启动的进程并清理副本。

每个阶段前 5 秒只计入采样峰值。其余样本统计私有工作集的中位数和 P95、总工作集与提交量的中位数、占整机的平均 CPU 百分比。汇总内存单位为 MiB，CSV 中的原始内存单位为字节。主窗口使用软件绘制，持续滚动时会增加 CPU 用量。
