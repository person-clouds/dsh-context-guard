// 按 Orca 的 hook 调用方式测试：先判定、再拒绝；安全命令原样放行。
import { assert, mountWorker, test } from 'orca/testing'
import * as main from './worker'

let seq = 0

function toolEvent(command: string, terminalId = 't-guard') {
  seq += 1
  return {
    agent: 'claude',
    workspaceId: null,
    terminalId,
    tool: 'Bash',
    input: { command },
    callId: `call-${seq}`,
  }
}

const sendEvent = (text: string) => ({
  terminalId: 't-send',
  text,
  enter: true,
  inputKind: 'driving' as const,
})

async function fireTool(worker: Awaited<ReturnType<typeof mountWorker>>, command: string, terminalId?: string) {
  return worker.hooks.fire('agent.tool.before', toolEvent(command, terminalId))
}

test('拒绝不可恢复与高风险命令', async () => {
  const worker = await mountWorker(main)
  const denied = [
    'rm -rf /',
    'rm -rf /home/zh/www/personalCloud',
    'rm -rf src',
    'rm -rf .git',
    'git clean -fdx',
    'git reset --hard HEAD~1',
    'sudo systemctl restart cups',
    'cat /home/zh/www/big.log',
    'curl https://example.com/api/items',
  ]
  for (const command of denied) {
    const result = await fireTool(worker, command)
    assert.equal(result.kind, 'deny', `应当拒绝: ${command}`)
  }
  await worker.deactivate()
})

test('放行安全命令与只读探测', async () => {
  const worker = await mountWorker(main)
  const allowed = [
    'ls -la',
    'git status --short',
    "sed -n '1,120p' /home/zh/www/AGENTS.md",
    'rm -f /tmp/context-guard-probe',
    'rm -rf node_modules',
    'rm -rf .tmp/cache',
    'rm -rf tests/fixtures',
    'rm -rf dist/',
    'sudo -n systemctl is-active cups',
    'sudo -n journalctl --since "-5 min" -u cups --no-pager',
  ]
  for (const command of allowed) {
    const result = await fireTool(worker, command)
    assert.equal(result.kind, 'continue', `应当放行: ${command}`)
  }
  await worker.deactivate()
})

test('终端发送文本同样走风险检查', async () => {
  const worker = await mountWorker(main)
  assert.equal((await worker.hooks.fire('terminal.send', sendEvent('rm -rf /'))).kind, 'deny')
  assert.equal((await worker.hooks.fire('terminal.send', sendEvent('ls -la'))).kind, 'continue')
  await worker.deactivate()
})

test('滚动窗口内工具调用超限后拒绝', async () => {
  const worker = await mountWorker(main)
  const terminalId = `t-budget-${Date.now()}`
  for (let index = 0; index < 120; index += 1) {
    const result = await fireTool(worker, 'true', terminalId)
    assert.equal(result.kind, 'continue', `第 ${index + 1} 次应放行`)
  }
  const over = await fireTool(worker, 'true', terminalId)
  assert.equal(over.kind, 'deny', '第 121 次应拒绝')
  await worker.deactivate()
})
