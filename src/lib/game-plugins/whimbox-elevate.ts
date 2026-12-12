import { execFile } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64')
const exists = (path: string) => access(path).then(() => true, () => false)

let elevated: Promise<boolean> | undefined

/** Whether this process already runs with an administrator token. Children then inherit it, so no prompt is needed. */
export function isElevated(): Promise<boolean> {
  elevated ??= new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'],
  { windowsHide: true, timeout: 10_000 }, (error, stdout) => resolve(!error && stdout.trim() === 'True')))
  return elevated
}

/**
 * Starts the process through a UAC prompt. The elevated side is a small wrapper that watches a stop file, because
 * a process that is not elevated cannot kill an elevated one. Output is not captured: upstream writes its own log file.
 */
export function elevatedLauncher(script: Script): NonNullable<RunOptions['launchProcess']> {
  return async (input, options) => {
    const directory = await mkdtemp(join(tmpdir(), 'whimbox-run-'))
    const stop = join(directory, 'stop')
    const done = join(directory, 'done')
    const denied = join(directory, 'denied')
    const env = input.env ?? {}
    const inner = [
      '$ErrorActionPreference = "Stop"',
      ...Object.entries(env).map(([key, value]) => `$env:${key.replace(/[^A-Za-z0-9_]/gu, '')} = ${quote(value)}`),
      `$p = Start-Process -FilePath ${quote(input.command ?? "")} -ArgumentList @(${(input.args ?? []).map(quote).join(',')}) -WorkingDirectory ${quote(input.cwd ?? directory)} -WindowStyle Hidden -PassThru`,
      'try {',
      '  while (-not $p.HasExited) {',
      `    if (Test-Path -LiteralPath ${quote(stop)}) { & taskkill.exe /PID $p.Id /T /F | Out-Null; break }`,
      '    Start-Sleep -Milliseconds 300',
      '  }',
      `} finally { Set-Content -LiteralPath ${quote(done)} -Value 'done' }`,
    ].join('\n')
    const outer = [
      `try { Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand',${quote(encode(inner))}) }`,
      `catch { Set-Content -LiteralPath ${quote(denied)} -Value 'denied'; exit 3 }`,
    ].join('\n')
    const wrapper: Script = { ...script, command: 'powershell.exe', cwd: directory, env: {},
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encode(outer)] }
    const requestStop = () => { void writeFile(stop, 'stop').catch(() => {}) }
    options.signal.addEventListener('abort', requestStop, { once: true })
    if (options.signal.aborted) requestStop()
    try {
      await runProcess(wrapper, { ...options, launchProcess: undefined })
    } catch (error) {
      if (await exists(denied)) throw new Error('未获得管理员授权，无法启动奇想盒后端。可在托管设置中关闭「以管理员运行」。', { cause: error })
      throw error
    } finally {
      options.signal.removeEventListener('abort', requestStop)
      if (options.signal.aborted) for (let wait = 0; wait < 40 && !await exists(done); wait++) await new Promise(resolve => setTimeout(resolve, 250))
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }
}
