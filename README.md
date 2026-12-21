# QuotaCycles

> 原作为 [jeongwookie/WhereMyTokens](https://github.com/jeongwookie/WhereMyTokens)。QuotaCycles 由 [Small-tailqwq](https://github.com/Small-tailqwq) 独立维护，属于非官方衍生版。 [原作版本](https://github.com/jeongwookie/WhereMyTokens/tree/b858239e5fbea1a2164b8dcc1d5195ad16dc360e) · [MIT 许可](LICENSE)

在 Windows 托盘里查看 Codex、Claude Code 和 Antigravity 的用量与重置倒计时，按实际额度窗口比较每个模型的 Token、API 等值美元和 Codex Credits。

**[下载 Windows x64 便携版](https://github.com/Small-tailqwq/QuotaCycles/releases/latest/download/QuotaCycles-v1.2.0-win-x64.zip)** · [版本说明与 SHA-256 校验](https://github.com/Small-tailqwq/QuotaCycles/releases/latest)

## 快速使用

1. 下载 Release 中的 win-x64.zip，完整解压到可写目录，双击 QuotaCycles.exe。无需安装 Node.js。便携版未签名。
2. 在对应官方客户端登录。首次启动需要索引本机记录，数据加载完成后再查看整期估算。
3. 点击「套餐配额」里的「周期明细」，选择服务和周期。点击「模型使用」中的服务名可筛选模型。

**联网条件**　Codex 和 Claude 的在线额度请求只使用 Windows 系统为目标地址指定的本机 HTTP 代理（localhost、127.0.0.1 或 [::1]）。直连规则、仅 SOCKS 代理和非本机代理都不会用于这些请求。未配置支持的代理时，仍可使用本机日志或已有缓存。此限制仅适用于本应用发出的 Codex 和 Claude 额度请求。

## 怎么读这些数字

| 功能 | 计算方式 |
| --- | --- |
| Codex 周期 | 从下次重置时间减去官方窗口长度。新周期提前开始时截断上期，同一窗口允许 10 秒时间波动。 |
| API 等值美元 | 按本机逐请求的标准 API 费率折算，适用时计入长上下文加价。 |
| Credits | 按 [OpenAI 费率](https://help.openai.com/en/articles/12642688) 和请求速度估算套餐内消耗。个人版 Fast 按 2 倍，支持 Ultrafast 的模型按 6 或 8 倍，速度未知按 1 倍暂估。另购点数、促销或服务端切换速度可能造成偏差。缺费率或用量明细时，仅汇总可折算的模型。仅自动审查缺费率时，整期与剩余估算标为 ≈。 |
| Skydive | 从本机活动时间戳推算时长。Pro 100 按每周 300 分钟估算占比，先从共享已用比例中扣除，再推算整周 Codex 额度。缺少活动历史时保留原估算。 |
| 整周估算 | 本机累计用量除以有效已用比例，达到 5% 后显示。剩余按共享额度剩余比例估算。 |

显示值用于比较工作负载。跨设备、切换账号、ChatGPT Work 共享消耗、静默监听、日志缺失和百分比取整都会影响结果。订阅的剩余额度和实际扣款请以服务商为准。周窗口和短窗口可能重叠。

## 账号周额与额度指数

在「趋势」下方点「查看额度指数」，或在 Codex 周期明细里点「查看账号周额」。账号周额按本机日志的创建账号、套餐和主要模型分别估算，主卡仍显示本机合计。每期的 C 点消耗除以已用比例得到推算周额。一个模型占本期可计价消耗至少 90% 才归入该模型，混合使用的周期单列。

从最近 90 天选取最多 6 个有效结束周期，已用至少 30%，且记录、费率和归属明确。满 2 期计算均值，满 3 期计算第 75 百分位作为乐观周额。额度指数为当期推算周额除以此前均值再乘 100，100 表示与历史均值持平。进行中的周期只显示暂估，不改变学习结果。Pro 100 的可调参考值仅供对比。

面板通过本地后台线程读取会话头和用量索引，以账号摘要作区分。缺失账号标识、跨账号续用同一会话、未知速度及其他设备或 ChatGPT 的共享消耗都可能影响估算。指数不表示官方额度或账号信用。

打开「Skydive 账号归属」可将本机活动库绑定到当前账号或取消绑定。单账号、单库时会推定归属，切换账号不会自动转移时长。多个库归入同一账号时，重叠时段只统计一次。按周期扣除已有记录的 Skydive 份额，无法归属或没有记录的周期保留原比例。

## 数据与隐私

- 配置和索引保存在 Windows 的 %APPDATA%/QuotaCycles。便携版也会在此目录写入数据。切勿公开上传此目录。
- Codex 读取本机日志和登录状态，通过 OpenAI 接口查询配额。Claude 优先使用 statusLine，必要时读取已有登录凭据向 Anthropic 请求用量。不会替你刷新 Claude 凭据。
- Antigravity 优先使用官方 agy CLI，也支持已运行客户端的 local RPC。Antigravity integration does not use Google OAuth, refresh tokens, Google cloud usage endpoints, or offline database fallback directly.
- Skydive 只查询本地 history_items 表的 created 时间。间隔不超过 60 秒的事件合为一段，保留活动区间用于重算。没有可用历史时无法还原精确监听时长。
- Codex 会在本机流式读取 `.jsonl` 和 `.jsonl.zst`，索引与趋势图沿用同一套请求去重规则。首次读取大量归档可能需要几分钟，无须手动解压。索引会保留本机按模型和秒汇总的用量及周额度快照，用于回放历史周期。
- 周期明细每类最多保留 52 期。完整扫描后，根据仍可读取的周额度快照补回已结束的 Codex 周期，并优先保留实时记录。提前重置会截断前一期。旧日志重置时间存在分钟级偏差，缺少周额度快照时可能只有用量趋势。重建索引会清空已有周期，再按现存日志回放。本版本未打包可选的任务栏助手。

## 历史数据升级与恢复

- 新版从本机 Codex 日志读取请求档位。日志可能轮转，项目只保留匹配需要的轮次、时间和速度。周期明细中，速度未知的记录单独显示。
- 首次打开旧版 `usage-index.sqlite` 时，先在同目录的 `usage-index.sqlite.migrations` 中创建备份并检查完整性，再转换数据库。首次升级需要额外磁盘空间和时间。只轮换这里由程序生成且验证过的备份，保留最近三份。其他手动备份不受影响。
- 逐次明细保留 8 天，小时和日汇总分别保留 35 天和 180 天。月度汇总、去重标识和压缩后的周期回放数据长期保存。恢复旧版本前请先退出程序，备份整个用户数据目录，使用与目标版本匹配的数据库和配置，避免混用不同版本的 WAL 文件。
- 「重置索引」（Reset index）会清空历史并从还存在的日志重新建立索引。已轮转的日志和速度可能无法恢复。正常升级无需重置。

## 从源码运行

设置中的服务复选框（provider checkboxes）控制各服务是否启用。服务适配器位于 `src/main/providers/`。

建议使用 Windows x64、Node.js 24 和 npm。开发环境依赖版本见 package-lock.json。发布的便携包使用 Electron 44.7.0 x64。

```powershell
npm ci
npm run build
npm run test:cycles
npm start
```

升级前可执行 `node scripts/verify-history.cjs "<旧版数据库备份路径>"`，对照原库在临时副本中执行两轮 Codex 扫描，检查历史明细、去重归属和月度汇总。请使用本机与日志对应的完整 v7 备份。验证期间不要替换源日志。

如需独立回放本机 Codex 日志，可以在编译后执行以下命令。输出包含个人用量，请保留在本机。该命令不会写入应用配置。

```powershell
node scripts/replay.cjs codex-history.local.json
```

## 来源

本项目基于 [jeongwookie/WhereMyTokens](https://github.com/jeongwookie/WhereMyTokens/tree/b858239e5fbea1a2164b8dcc1d5195ad16dc360e) 1.26.0 独立修改，保留 [MIT 许可与原作者署名](LICENSE)。上游文档和部分界面仍沿用 WhereMyTokens 名称。QuotaCycles 为社区工具，与各服务商无隶属关系。
