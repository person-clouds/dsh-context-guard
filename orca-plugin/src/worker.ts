// context-guard（Orca 版）：在 Orca 代理执行工具或终端发送文本前做风险兜底。
//
// 从 dsh-context-guard 移植了三类规则：
//   1. 高风险命令（risk.js 的 patternRules）
//   2. 命令形态拦截（command-lint.js：整文件 cat、无排除递归搜索、裸 curl API）
//   3. 单窗口工具调用预算（原 turn-budget 的硬上限，Orca 下改为滚动 10 分钟）
//
// 边界（与 DSH 版不同，详见 orca-plugin/README.md）：
//   - 只能拒绝，不能弹「是否允许」确认；Claude Code 会收到 deny 原因。
//   - 只对 Claude Code 生效；其他代理只上报调用，Orca 忽略 hook 结果。
//   - agent.tool.after 是只读观察，无法改写工具输出，因此不移植输出裁剪与去重。
//   - 人手输入的 prompt 不经 hook，/V 的只读态无法由本插件硬拦。
import type { OrcaWorkerApi } from 'orca/worker'

const MAX_CALLS_PER_WINDOW = 120
const WINDOW_MS = 10 * 60 * 1000

type Rule = {
  code: string
  message: string
  test: (text: string, raw: string) => boolean
}

type Verdict = {
  code: string
  detail: string
}

type LintReason = {
  code: string
  message: string
  alternative: string
}

/** 去掉引号内容，避免「说明文字里提到 rm」被当成命令。 */
function stripQuoted(raw: string): string {
  return raw.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

function segmentsOf(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '')
}

function tokensOf(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|[^\s;&|()]+/g) ?? []
}

// ---------- rm 放行边界 ----------

const SAFE_RM_PREFIXES = [
  /^\/tmp(?:\/|$)/,
  /^\/var\/tmp(?:\/|$)/,
  /^\/home\/[^/]+\/opt(?:\/|$)/,
  /^~\/opt(?:\/|$)/,
]

// 可重来目录：DSH 版对这些路径是「询问」，Orca 只能 deny，因此改为放行，
// 否则 rm -rf node_modules / .tmp / tests 这类日常清理会被硬拦。
const ARTIFACT_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.cache', '.next', '.nuxt', '.output',
  '.parcel-cache', '.svelte-kit', '.turbo', '.vite', '.nyc_output', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target', '.gradle', 'out', 'tmp', 'temp',
])
const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__'])
const TEST_DIR_PATTERNS = [/^test[-_.]/, /[-_.]test$/, /[.](?:test|spec)$/]
const TEMP_SEGMENT_PREFIXES = ['.tmp', '.run', '.temp']

/** 目标是否落在可重来目录（构建产物、测试目录、cwd 临时目录段）。 */
function isRecoverablePath(target: string): boolean {
  const value = normalizedTarget(target)
  if (!value || value.split('/').includes('..') || /[*?[\]{}]/.test(value)) return false
  return value.split('/').filter(Boolean).some((segment) => {
    const name = segment.toLowerCase()
    return ARTIFACT_DIRS.has(name) ||
      TEST_DIR_NAMES.has(name) ||
      TEST_DIR_PATTERNS.some((pattern) => pattern.test(name)) ||
      TEMP_SEGMENT_PREFIXES.some((prefix) => name.startsWith(prefix))
  })
}

const RM_RE = /(?:^|[;&|]\s*)(?:(?:sudo|doas)\s+)?rm\s+([^;&|\n]+)/g

function normalizedTarget(token: string): string {
  return token.replace(/^['"]|['"]$/g, '').replace(/\/+$/, '') || '/'
}

/** 仅当所有 rm 目标都在可重来目录（/tmp、~/opt 等）时才放行。 */
function safeRmOnly(raw: string): boolean {
  const text = stripQuoted(raw)
  if (/\bxargs\b[^\n]*\brm\b/.test(text)) return false
  RM_RE.lastIndex = 0
  let match: RegExpExecArray | null = null
  let sawRm = false
  while ((match = RM_RE.exec(text)) !== null) {
    sawRm = true
    const args = tokensOf(match[1] ?? '')
    const targets = args.filter((arg) => arg !== '--' && !arg.startsWith('-'))
    if (targets.length === 0) return false
    for (const target of targets) {
      if (target === '*' || /[*?[\]{}]/.test(target)) return false
      if (SAFE_RM_PREFIXES.some((prefix) => prefix.test(normalizedTarget(target)))) continue
      if (isRecoverablePath(target)) continue
      return false
    }
  }
  return sawRm
}

/** 递归 rm 的目标是否落在项目目录本身（工作区项目目录不可整目录删除）。 */
function recursiveRmHitsProject(raw: string): boolean {
  const text = stripQuoted(raw)
  RM_RE.lastIndex = 0
  let match: RegExpExecArray | null = null
  while ((match = RM_RE.exec(text)) !== null) {
    const args = tokensOf(match[1] ?? '')
    const recursive = args.some((arg) => /^-{1,2}[A-Za-z]*[rR]/.test(arg) || arg === '--recursive')
    if (!recursive) continue
    const targets = args.filter((arg) => arg !== '--' && !arg.startsWith('-'))
    for (const target of targets) {
      const normalized = normalizedTarget(target)
      if (/^(?:\/home\/zh\/www|~)\/[^/]+$/.test(normalized)) return true
    }
  }
  return false
}

// ---------- sudo 放行边界 ----------

const SUDO_READONLY = new Set([
  'ls', 'stat', 'readlink', 'realpath', 'file', 'wc', 'head', 'tail', 'cat', 'grep',
  'id', 'whoami', 'groups', 'pwd', 'uptime', 'uname', 'df', 'du', 'free', 'ps',
  'netstat', 'journalctl', 'systemctl',
])

const SYSTEMCTL_READONLY = new Set([
  'status', 'show', 'is-active', 'is-enabled', 'is-failed',
  'list-units', 'list-unit-files', 'list-timers', 'cat', 'help',
])

function isSudoProbe(segment: string): boolean {
  const tokens = tokensOf(segment)
  if (tokens[0] !== 'sudo') return false
  const rest = tokens.slice(1)
  if (!rest.includes('-n') && !rest.includes('--non-interactive')) return false
  const last = rest[rest.length - 1]
  return last === 'true' || last === '-v' || last === '--validate'
}

function isSudoReadOnly(segment: string): boolean {
  const tokens = tokensOf(segment)
  if (tokens[0] !== 'sudo') return false
  let index = 1
  let nonInteractive = false
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === '-n' || token === '--non-interactive') {
      nonInteractive = true
      index += 1
      continue
    }
    if (token === '--') {
      index += 1
      break
    }
    if (token.startsWith('-')) return false
    break
  }
  if (!nonInteractive || index >= tokens.length) return false
  const command = (tokens[index].split('/').pop() ?? '')
  if (!SUDO_READONLY.has(command)) return false
  if (command === 'journalctl') {
    return !tokens.slice(index + 1).some((token) => /^--(?:vacuum|rotate|flush)/.test(token))
  }
  if (command === 'systemctl') {
    return SYSTEMCTL_READONLY.has(tokens[index + 1] ?? '')
  }
  return true
}

function hasPrivilegeEscalation(raw: string): boolean {
  const text = stripQuoted(raw)
  if (/(?:^|[;&|]\s*)su\s+-/.test(text)) return true
  for (const segment of segmentsOf(raw)) {
    const tokens = tokensOf(segment)
    if (tokens[0] === 'doas') return true
    if (tokens[0] === 'sudo' && !isSudoProbe(segment) && !isSudoReadOnly(segment)) return true
  }
  return false
}

// ---------- 风险规则（移植自 dsh-context-guard/lib/risk.js） ----------

const RISK_RULES: Rule[] = [
  {
    code: 'destructive-rm',
    message: '包含删除文件/目录命令（rm）',
    test: (text, raw) => (/(?:^|[;&|()\n]\s*)(?:(?:sudo|doas)\s+)?rm\s+/.test(text) ||
      /\bxargs\b[^\n]*\brm\b/.test(text)) && !safeRmOnly(raw),
  },
  {
    code: 'repo-delete',
    message: '可能删除仓库元数据或批量文件',
    test: (text) => /\brm\s+[^\n]*\/?\.git(?:\s|$|\/)/.test(text) || /\brm\s+[^\n]*\*/.test(text),
  },
  {
    code: 'find-delete',
    message: 'find -delete 会批量删除匹配文件',
    test: (text) => /\bfind\b[^\n]*\s-delete\b/.test(text),
  },
  {
    code: 'disk-destructive',
    message: '包含磁盘/分区/不可恢复删除操作',
    test: (text) => /\b(?:dd|mkfs(?:\.\w+)?|wipefs|fdisk|parted|shred)\b/.test(text) ||
      /\btruncate\s+-s\s*0\b/.test(text) ||
      />\s*\/dev\/sd[a-z]/.test(text),
  },
  {
    code: 'git-destructive',
    message: '包含丢弃改动、强推、删分支或清理 git 历史的命令',
    test: (text) => /\bgit\s+reset\s+--hard\b/.test(text) ||
      /\bgit\s+clean\s+-[A-Za-z]*[fdx]/.test(text) ||
      /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f(?:\s|$))/.test(text) ||
      /\bgit\s+(?:branch\s+-D|tag\s+-d|remote\s+remove)\b/.test(text) ||
      /\bgit\s+checkout\s+--\s+\./.test(text) ||
      /\bgit\s+(?:reflog\s+expire|gc\s+--prune)\b/.test(text),
  },
  {
    code: 'system-power',
    message: '会停止服务、关机或删除定时任务',
    test: (text) => /(?:^|[;&|]\s*)(?:reboot|shutdown|poweroff|halt|init\s+0)\b/.test(text) ||
      /(?:^|[;&|]\s*)(?:sudo\s+)?(?:systemctl|service)\s+(?:stop|disable|mask)\b/.test(text) ||
      /\bcrontab\s+-r\b/.test(text),
  },
  {
    code: 'kill-broad',
    message: '大范围杀进程可能造成服务中断',
    test: (text) => /\bkill\s+-9\s+-1\b/.test(text) || /\bpkill\s+-9\b/.test(text) || /\bkillall\b/.test(text),
  },
  {
    code: 'firewall-flush',
    message: '清空或关闭防火墙',
    test: (text) => /\biptables\s+-F\b/.test(text) || /\bufw\s+disable\b/.test(text) || /\bnft\s+flush\b/.test(text),
  },
  {
    code: 'container-delete',
    message: '删除容器、镜像、数据卷或 K8s 资源',
    test: (text) => /\bdocker\s+(?:system\s+prune|volume\s+rm|container\s+prune|image\s+prune|rm\s+-f|rmi\s+-f)\b/.test(text) ||
      /\bkubectl\s+delete\b/.test(text) || /\bhelm\s+uninstall\b/.test(text),
  },
  {
    code: 'database-destructive',
    message: '不可恢复的数据库删除/清空操作',
    test: (text) => /\b(?:drop\s+(?:database|table)|truncate\s+table)\b/i.test(text) ||
      /\bdelete\s+from\b(?![^\n]*\bwhere\b)/i.test(text),
  },
  {
    code: 'download-execute',
    message: '从网络下载内容并直接执行，极可能是恶意脚本',
    test: (text) => /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/.test(text) ||
      /\b(?:ba)?sh\s+<\(\s*(?:curl|wget)\b/.test(text) ||
      /\b(?:ba)?sh\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/.test(text),
  },
  {
    code: 'privilege-escalation',
    message: '使用提权命令（sudo/doas/su）',
    test: (text, raw) => hasPrivilegeEscalation(raw),
  },
  {
    code: 'shell-history',
    message: '清理 shell 历史记录',
    test: (text) => /\bhistory\s+-c\b/.test(text) || /\brm\s+[^\n]*\.bash_history\b/.test(text),
  },
]

/** 兜底规则：不因 /tmp、只读 sudo 等放行边界而豁免。 */
const FLOOR_RULES: Rule[] = [
  {
    code: 'floor-git-clean',
    message: 'git clean 会不可恢复地删除未跟踪文件',
    test: (text) => /\bgit\s+clean\s+-[A-Za-z]*[fdx]/.test(text),
  },
  {
    code: 'floor-rm-wildcard',
    message: 'rm 使用通配目标，无法确认删除范围',
    test: (text) => /\brm\s+[^\n]*\*/.test(text),
  },
  {
    code: 'floor-repo-meta',
    message: '递归删除包含 .git 的目录',
    test: (text) => /\brm\s+[^\n]*\.git(?:\s|$|\/)/.test(text),
  },
  {
    code: 'floor-workspace-delete',
    message: '递归删除工作区项目目录本身',
    test: (_text, raw) => recursiveRmHitsProject(raw),
  },
]

// ---------- 命令形态拦截（移植自 command-lint.js） ----------

const SEGMENT_SPLIT_RE = /\s*(?:&&|\|\||;|\n)\s*/
const HOME_TARGET_RE = /^(?:~|\$HOME|\$\{HOME\})(?:\/.*)?$|^\/home\/[^/]+(?:\/.*)?$/
const CURL_RE = /(?:^|[;&|]\s*)curl\b([^;&|\n]*)/g

function segmentsOfLint(command: string): string[] {
  return String(command || '').split(SEGMENT_SPLIT_RE).map((segment) => segment.trim()).filter(Boolean)
}

function tokensOfLint(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|[^\s;&|()]+/g) ?? []
}

function lintNormalizedToken(token: string): string {
  return String(token || '').replace(/^['"]|['"]$/g, '').replace(/\/+$/g, '') || '/'
}

function hasExclusions(segment: string): boolean {
  return /--glob(?:=|\s+)['"]?!/i.test(segment) ||
    /--exclude(?:-dir)?(?:=|\s+)/i.test(segment) ||
    /(?:^|\s)-g\s+['"]?!/i.test(segment)
}

const CAT_REDIRECT_RE = /^\s*(?:-[A-Za-z]+\s+)*>{1,2}\s*\S/
const HEREDOC_END_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*$/

function lintWholeCat(command: string): LintReason | null {
  let inHeredoc = false
  for (const segment of segmentsOfLint(command)) {
    if (inHeredoc) {
      if (HEREDOC_END_RE.test(segment)) inHeredoc = false
      continue
    }
    if (/<<-?['"]?[A-Za-z_]/.test(segment)) {
      inHeredoc = true
      continue
    }
    const tokens = tokensOfLint(segment)
    const commandIndex = tokens.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token))
    if (commandIndex < 0) continue
    const commandName = tokens[commandIndex].replace(/^['"]|['"]$/g, '')
    if (commandName !== 'cat') continue
    const args = tokens.slice(commandIndex + 1)
    if (args.length === 0 || args[0].startsWith('<')) continue
    if (/\|/.test(segment)) continue
    if (CAT_REDIRECT_RE.test(args.join(' '))) continue
    return {
      code: 'whole-file-cat',
      message: '整文件 cat 可能把大文件一次性放进上下文',
      alternative: "用 Read({ file_path: '<file>', limit: 120 })；或 sed -n '1,120p' <file>；按关键词：Grep({ pattern: '关键词', path: '<file>' })；确需全文再分页读。",
    }
  }
  return null
}

function lintRecursiveSearch(command: string): LintReason | null {
  for (const segment of segmentsOfLint(command)) {
    const tokens = tokensOfLint(segment)
    const hasGrep = tokens.some((token) => /(?:^|\/)grep$/.test(token))
    const hasRg = tokens.some((token) => /(?:^|\/)rg$/.test(token))
    if (!hasGrep && !hasRg) continue
    if (hasGrep && !tokens.some((token) => /^(?:-r|-R|--recursive)$/.test(token))) continue
    if (hasExclusions(segment)) continue
    const targets = tokens.filter((token) => HOME_TARGET_RE.test(lintNormalizedToken(token)))
    if (targets.length === 0) continue
    return {
      code: 'recursive-home-search',
      message: `在 ${targets[0]} 做无排除的递归搜索，容易扫到 node_modules/缓存并产生巨量输出`,
      alternative: `用 Grep({ pattern: '关键词', path: '${targets[0]}' })；或收窄并排除依赖：rg -n --glob '!**/node_modules/**' --glob '!**/.git/**' '关键词' ${targets[0]}`,
    }
  }
  return null
}

function lintBareCurlApi(command: string): LintReason | null {
  const text = String(command || '')
  CURL_RE.lastIndex = 0
  let match: RegExpExecArray | null = null
  while ((match = CURL_RE.exec(text)) !== null) {
    const block = match[1] || ''
    if (!/\/api(?:\/|\b)/i.test(block)) continue
    if (/(?:^|\s)(?:-o|--output|--head|-I|--range|-r|--max-filesize)(?:\s|=|$)/.test(block)) continue
    const tail = text.slice(match.index + match[0].length)
    if (/^\s*\|\s*(?:jq|python|node|head|sed)\b/.test(tail)) continue
    return {
      code: 'bare-curl-api',
      message: '裸 curl API 可能把未裁剪的大响应直接放进上下文',
      alternative: "先裁剪字段或落盘：curl ... | jq '{field1,field2}'；或 curl -o /tmp/out.json ... 后再 jq 查询 /tmp/out.json。",
    }
  }
  return null
}

function lintCommand(command: string): LintReason[] {
  return [lintWholeCat(command), lintRecursiveSearch(command), lintBareCurlApi(command)]
    .filter((reason): reason is LintReason => reason !== null)
}

// ---------- 工具调用预算 ----------

const callLog = new Map<string, number[]>()

/** 记录一次工具调用并返回滚动窗口内的次数。 */
function recordCall(key: string): number {
  const now = Date.now()
  const recent = (callLog.get(key) ?? []).filter((at) => now - at < WINDOW_MS)
  recent.push(now)
  callLog.set(key, recent)
  return recent.length
}

// ---------- 判定 ----------

function previewOf(raw: string): string {
  return raw.replace(/\s+/g, ' ').slice(0, 300)
}

function checkCommand(raw: string): Verdict | undefined {
  const text = stripQuoted(raw)
  for (const rule of FLOOR_RULES) {
    if (rule.test(text, raw)) {
      return {
        code: rule.code,
        detail: `${rule.message}。命令：${previewOf(raw)}。这是不可恢复操作；请让用户手动执行，或拆成可回滚的单步操作。`,
      }
    }
  }
  for (const rule of RISK_RULES) {
    if (rule.test(text, raw)) {
      return {
        code: rule.code,
        detail: `${rule.message}。命令：${previewOf(raw)}。context-guard 在 Orca 下只能拒绝、不能代用户确认；需要执行时请让用户明确授权后手动运行。`,
      }
    }
  }
  const reasons = lintCommand(raw)
  if (reasons.length > 0) {
    return {
      code: reasons.map((reason) => reason.code).join(', '),
      detail: reasons.map((reason) => `${reason.message}。改用：${reason.alternative}`).join('\n'),
    }
  }
  return undefined
}

function commandOf(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object') return undefined
  const command = (input as Record<string, unknown>).command
  return typeof command === 'string' && command.trim() !== '' ? command : undefined
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.hooks.on('agent.tool.before', (event) => {
    const key = event.terminalId ?? 'unknown'
    const count = recordCall(key)
    if (count > MAX_CALLS_PER_WINDOW) {
      return {
        deny: `context-guard(orca): 工具调用预算超限（${count}/${MAX_CALLS_PER_WINDOW} 次 / 10 分钟）。先收敛：已完成 / 未完成 / 下一步，再继续。`,
      }
    }
    const command = commandOf(event.input)
    if (command === undefined) return undefined
    const verdict = checkCommand(command)
    if (verdict === undefined) return undefined
    orca.log(`denied ${event.tool} in ${key}: ${verdict.code}`)
    return { deny: `context-guard(orca): ${verdict.code} — ${verdict.detail}` }
  })

  orca.hooks.on('terminal.send', (event) => {
    const verdict = checkCommand(event.text)
    if (verdict === undefined) return undefined
    orca.log(`denied terminal.send in ${event.terminalId}: ${verdict.code}`)
    return { deny: `context-guard(orca): ${verdict.code} — ${verdict.detail}` }
  })
}
