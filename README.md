# HemoQuota

在 Windows 托盘查看 Codex、Claude Code 和 Antigravity 的剩余额度、用量与重置时间。HemoQuota 是 QuotaCycles 的 Blood 原生重写版，使用 Direct3D 12 和 DirectWrite 绘制界面。

[下载 Windows x64 版](https://github.com/Small-tailqwq/HemoQuota/releases/latest) · [旧版 QuotaCycles v1.2.0](https://github.com/Small-tailqwq/HemoQuota/releases/tag/v1.2.0) · [许可](LICENSE)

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

### Codex 的“校准中”是什么意思？

主卡片按当前周期的净消耗比例推算满额。净消耗低于 5% 时，仍显示已用 C 点和剩余百分比，满额显示“--”，剩余 C 点显示“校准中”。达到 5% 且模型用量可计价后，满额按已用 C 点除以净消耗比例估算。下方的历史周期均值单独展示。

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

应用读取本机登录信息及用量日志，通过服务商接口或本机服务查询额度。默认仅使用本机回环代理访问外部额度接口。设置中的自动代理模式可能直连。配置和账本保存在 `%APPDATA%\HemoQuota`。请勿将这些文件、凭据或未脱敏的诊断输出放进公开 Issue。

## 从源码构建

使用 Windows x64、PowerShell 7、Blood 0.0.23、LLVM 23、MSVC C++ Build Tools 和 Windows SDK。将 Blood 和 LLVM 加入 PATH，或将 LLVM_BIN 指向 LLVM 的 bin 目录。

```powershell
. ./scripts/env.ps1
blood test
blood lint
./scripts/build.ps1 -GuiSubsystem
./target/HemoQuota.exe --demo
```

构建脚本会运行 blood check 并嵌入应用图标。演示模式使用示例数据。可用以下命令导出演示图或测试指定目录的扫描速度。

```powershell
./target/HemoQuota.exe --headless-render dashboard.png --demo --lang zh --width 540 --height 1220
./target/HemoQuota.exe --bench-scan 'C:\path\to\sessions'
```

## 来源

本项目由 [Small-tailqwq](https://github.com/Small-tailqwq) 独立维护，源自 [jeongwookie/WhereMyTokens](https://github.com/jeongwookie/WhereMyTokens/tree/b858239e5fbea1a2164b8dcc1d5195ad16dc360e)。采用 [MIT 许可](LICENSE)。与上述服务商无官方关联。
