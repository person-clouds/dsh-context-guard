# context-guard for Orca（orca-plugin/）

把 `dsh-context-guard` 的**风险兜底**和**命令形态拦截**迁到 Orca：在 Orca 代理执行工具、或 Orca 向终端发送文本之前拒绝危险命令。实现为 Orca `trusted-worker` 插件，使用两个 hook：

- `agent.tool.before`：Claude Code 代理的工具调用会等待判定；返回 `{ deny }` 拒绝。
- `terminal.send`：Orca/CLI/插件准备发往终端的文本；危险命令拒绝。

两者都声明了 `"onError": "deny"`——插件崩溃、超时或没启动时**失败即拒绝**，避免 guard 失效放行。

## 安装（需用户确认权限）

```bash
cd /home/zh/www/dsh-context-guard
orca plugin validate ./orca-plugin --json     # 本地校验，不加载
orca plugin test ./orca-plugin --json         # 跑 src/worker.test.ts
orca plugin inspect ./orca-plugin --json      # 看它贡献的 hook 与所需权限
orca plugin install ./orca-plugin --approve <fingerprint>
```

`orca plugin inspect` 会打印加载所需的批准指纹；**批准即授予该插件在本机以你的用户权限运行 Node 代码**。不装时不影响 DSH 版。

卸载/回滚：

```bash
orca plugin disable context-guard-orca
orca plugin uninstall context-guard-orca
```

## 移植了什么

| DSH 能力 | Orca 版 | 说明 |
|---|---|---|
| 风险命令检查（rm、git 破坏、磁盘、关机、杀进程、防火墙、容器、数据库、下载即执行、提权、清历史） | ✅ 移植 | 规则来自 `lib/risk.js` 的 `patternRules`；含 sudo 只读探测、`/tmp`、`~/opt` 等放行边界 |
| rm 的可重来目录 | ✅ 扩展 | 因 Orca 只能 deny（DSH 版是 ask），`node_modules`、`dist`、`build`、`coverage`、`.cache`、`.tmp*`、`tests/` 等可重来目录直接放行；删项目目录本身仍拒绝 |
| 风险兜底（删 `.git`、rm 通配、递归删项目目录、`git clean -fdx`） | ✅ 移植 | 不受放行边界影响，始终拒绝 |
| 命令形态拦截（整文件 `cat`、无排除递归搜索、裸 `curl .../api`） | ✅ 移植 | 拒绝并给出 `Read`/`Grep` 等有界替代 |
| 单轮调用门禁 | ⚠️ 近似 | Orca hook 没有人手 prompt 的轮次边界，改为**滚动 10 分钟 / 120 次**硬拒绝；DSH 版是单轮 80 提醒、120 拒绝 |
| 危险命令「先确认」 | ⚠️ 降级 | Orca hook 只能 `deny`，没有 `ask`；拒绝原因会回到 Claude Code，由用户决定是否授权后手动执行 |
| 输出预算（head/tail、落盘） | ❌ 不移植 | `agent.tool.after` 是只读观察，不能改写工具输出 |
| 去重与 diff | ❌ 不移植 | 同上，拿不到可替换的结果 |
| 压缩归档、指标、清理 | ❌ 不移植 | 依赖 DSH session 事件与数据目录 |
| 文档提交门禁 | ❌ 未移植 | worker 不执行 shell；可在后续版本用 `agent.tool.before` 对 `git commit` 做提示 |
| 链接白名单（`unknown-link` / `insecure-http` / WebFetch） | ❌ 未移植 | 需要完整 host 白名单；当前只拦 `curl ... \| bash` 这类下载即执行，WebFetch 的 `url` 不在 `input.command` 检查范围内 |
| `V：` 只读核验态 | ❌ 不可硬拦 | 人手输入的 prompt 不进 `agent.prompt.before`，Orca 也无会话标题 API |

## 生效范围

- **只对 Claude Code 代理生效**。Orca 文档：其他代理只上报工具调用，hook 结果被忽略；SSH/WSL 宿主暂不 hook。
- 规则是正则启发式，可能误报（例如任何 `dd` 都会被拦）或漏报（引号内、变量展开后的命令）；它是安全兜底，不是沙箱。
- 人手敲进终端的命令不经过 `terminal.send`（Orca 明确不 hook 人工输入）；`terminal.send` 覆盖的是 Orca、CLI、插件发起的文本。
- 不监听网络请求、不读取凭据、不写磁盘。

## 测试

```bash
orca plugin test ./orca-plugin --json
```

覆盖：高风险命令拒绝、安全命令放行、`/tmp` 与只读 sudo 放行、终端发送、120 次预算边界。
