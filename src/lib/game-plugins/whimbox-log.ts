import type { AdapterTaskEvent, ResultSection, RunResult } from '@auto-mas/plugin-sdk/server/run-lifecycle'

/**
 * Reads the upstream loguru log (`YYYY-MM-DD HH:MM:SS.mmm | LEVEL | module:func:line - message`).
 * Block messages that contain newlines continue on lines without a timestamp column.
 *
 * The top-level task always prints `一条龙任务完成: <message>` followed by `任务结束，程序退出`, so the end line
 * only proves the process finished. `<message>` starts with `任务结果如下：` when the run completed, otherwise it
 * is the reason upstream gave for stopping.
 */
const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \|/u
const completionMarker = '一条龙任务完成:'
const terminalMarker = '任务结束，程序退出'
const resultHead = '任务结果如下：'
const adminMarker = '请用管理员权限运行'
const adminMessage = '奇想盒需要管理员权限运行。请在托管设置中开启「以管理员运行」，或以管理员身份运行 AUTO-MASC。'
/** Upstream prints these with an error prefix, but they only mean there is nothing to do today. */
const benign = ['正在挖掘，无法收获']
/** Step names registered by upstream's one-dragon task. Each is logged as `✅ <name>` when the step begins. */
const stepNames = new Set([
  '自动启动游戏', '美鸭梨挖掘', '自动打开常驻能力', '开始家园日常', '按顺序分配体力', '收集星光结晶', '开始完成星海拾光',
  '开始完成奇迹之冠巅峰赛', '领取奇迹之旅奖励', '执行前置自定义步骤', '执行后置自定义步骤', '切换账号',
  '当前账号一条龙已完成', '一条龙结束', '执行一条龙结束操作',
])

export type WhimboxVerdict =
  | { status: 'success'; message: string; block?: string }
  | { status: 'failed' | 'fatal' | 'early'; message: string }

function messageOf(line: string) {
  const index = line.indexOf(' - ')
  return (index < 0 ? line : line.slice(index + 3)).trim()
}

export class WhimboxLog {
  private completion?: string[]
  private capturing = false
  private terminal = false
  private fatal = false
  private active?: { id: string; label: string }
  private readonly notes: string[] = []

  private readonly task?: (event: AdapterTaskEvent) => void

  constructor(task?: (event: AdapterTaskEvent) => void) { this.task = task }

  /** True once the run has ended by itself, so the host can stop waiting for the process. */
  get complete() { return this.terminal || this.fatal }

  line(raw: string) {
    if (!timestamp.test(raw)) {
      if (this.capturing) this.completion?.push(raw.replace(/\r$/u, ''))
      return
    }
    this.capturing = false
    const message = messageOf(raw)
    if (message.includes(adminMarker)) this.fatal = true
    const mark = message.indexOf(completionMarker)
    if (mark >= 0) {
      this.completion = [message.slice(mark + completionMarker.length).trim()]
      this.capturing = true
    }
    if (message.includes(terminalMarker)) this.terminal = true
    if (message.startsWith('✅')) this.step(message.slice(1).trim())
    else if (message.startsWith('❌')) this.problem(message, 'failed')
    else if (message.startsWith('🛑')) this.problem(message, 'cancelled')
  }

  private emit(event: AdapterTaskEvent) {
    try { this.task?.(event) } catch { /* progress display must not interrupt the run */ }
  }

  private close(status: 'completed' | 'failed' | 'skipped' | 'cancelled', message?: string) {
    if (!this.active) return
    this.emit({ ...this.active, status, ...(message && { message: message.slice(0, 500) }) })
    this.active = undefined
  }

  private step(name: string) {
    if (!stepNames.has(name)) return
    this.close('completed')
    this.active = { id: `step:${name}`, label: name }
    this.emit({ ...this.active, status: 'started' })
  }

  private problem(message: string, status: 'failed' | 'cancelled') {
    const text = message.replace(/^(?:❌|🛑)\s*/u, '')
    if (benign.some(item => text.includes(item))) return this.close('skipped', text)
    const note = message.slice(0, 500)
    if (!this.notes.includes(note) && this.notes.length < 50) this.notes.push(note)
    this.close(status, text)
  }

  private completionText() {
    return this.completion?.join('\n').trim()
  }

  verdict(): WhimboxVerdict {
    if (this.fatal) return { status: 'fatal', message: adminMessage }
    if (this.terminal) {
      const text = this.completionText()
      if (!text || text.includes(resultHead)) {
        const head = text?.indexOf(resultHead) ?? -1
        return { status: 'success', message: '奇想盒一条龙序列已完成', ...(text && head >= 0 && { block: text.slice(head).trim() }) }
      }
      const first = text.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? text
      return { status: 'failed', message: `奇想盒运行失败：${first.slice(0, 200)}` }
    }
    return { status: 'early', message: '奇想盒在完成任务前退出' }
  }

  /** Closes the step that is still open once the verdict is known. */
  settle(verdict: WhimboxVerdict) {
    if (verdict.status === 'success') this.close('completed')
    else this.close('failed', verdict.message)
  }

  result(verdict: WhimboxVerdict): RunResult {
    const sections = verdict.status === 'success' && verdict.block ? parseBlock(verdict.block) : []
    const rows = sections.flatMap(section => section.rows)
    const count = (value: string) => rows.filter(row => row.value === value || String(row.value).startsWith(value)).length
    const fields = { 完成: count('完成'), 跳过: count('跳过'), 未完成: count('未完成') + count('失败') }
    if (this.notes.length) sections.push({ title: '未完成原因（上游提示原文）',
      rows: this.notes.map((note, index) => ({ label: `提示 ${index + 1}`, value: note.slice(0, 500) })) })
    if (verdict.status !== 'success') return { outcome: 'failed', summary: verdict.message.slice(0, 1000), sections }
    const hasBlock = rows.length > 0
    return {
      outcome: fields.未完成 > 0 ? 'incomplete' : 'completed',
      summary: hasBlock ? `完成 ${fields.完成} 项，跳过 ${fields.跳过} 项，未完成 ${fields.未完成} 项` : verdict.message,
      ...(hasBlock && { fields }), sections,
    }
  }
}

const statusMarks: [string, string][] = [['✅', '完成'], ['⏭', '跳过'], ['❌', '未完成']]

/** Splits the `任务结果如下：` block into one section per game account. */
export function parseBlock(block: string): ResultSection[] {
  const sections: ResultSection[] = []
  let current: ResultSection | undefined
  const open = (title: string) => {
    current = { title, rows: [] }
    sections.push(current)
  }
  for (const raw of block.split(/\r?\n/u).slice(1)) {
    const line = raw.trim()
    if (!line || /^=+$/u.test(line)) continue
    if (/^账号.{0,40}[：:]$/u.test(line)) { open(line.replace(/[：:]$/u, '')); continue }
    const mark = statusMarks.find(([symbol]) => line.startsWith(symbol))
    if (!mark) continue
    if (!current) open('一条龙结果')
    if (current!.rows.length >= 200) continue
    const rest = line.replace(/^(✅|⏭️?|❌)\s*/u, '')
    const failure = mark[1] === '未完成' ? rest.match(/^(.*?)失败[：:](.*)$/u) : undefined
    const label = (failure ? failure[1] : rest).replace(/(已完成|已跳过|未完成|成功|失败)$/u, '').trim() || rest
    current!.rows.push({ label: label.slice(0, 100), value: failure ? `未完成：${failure[2].trim()}`.slice(0, 500) : mark[1] })
  }
  return sections
}
