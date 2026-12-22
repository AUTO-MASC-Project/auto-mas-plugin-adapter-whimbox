import { createHash } from 'node:crypto'
import { delimiter, dirname, join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import { serverClock } from '@auto-mas/plugin-sdk/server/game-clock'
import { assertWindowsProgramIdle, directoryField, existingPath, requiredText, runObservedProcess, windowsOnly } from '../../shared/game-plugins/native.ts'
import { nativeConfigurationComponents, readNativeConfigurationFile, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import { WhimboxLog } from './whimbox-log.ts'
import { elevatedLauncher, isElevated } from './whimbox-elevate.ts'
import { assertInstallation, ensureBackendUpdated } from './whimbox-update.ts'
import { validateWhimboxAccount, whimboxCatalog, whimboxConfigSource, whimboxCatalogFiles, whimboxConfigLeaves, whimboxSettingsSchema } from './whimbox-settings.ts'

const configurationFile = 'config.json'
const stepSection = 'OneDragonDefaultSteps'

async function whimboxLaunch(config: Input) {
  const cwd = requiredText(config, 'installRoot', '奇想盒安装目录')
  const pythonRoot = join(cwd, 'python-embedded')
  const command = await existingPath(join(pythonRoot, 'python.exe'), '奇想盒内置 Python')
  return {
    command, cwd, args: ['-s', '-m', 'whimbox.main', 'startOneDragon'],
    env: { PYTHONHOME: pythonRoot, PATH: `${pythonRoot}${delimiter}${process.env.PATH ?? ''}` },
    logs: { directory: join(cwd, 'logs'), filenames: /^whimbox-\d{4}-\d{2}-\d{2}\.log$/u },
  }
}

export async function whimboxNativeConfiguration(input: Input): Promise<NativeConfigurationSource> {
  const root = await existingPath(requiredText(input, 'installRoot', '奇想盒安装目录'), '奇想盒安装目录', true)
  const backend = await whimboxLaunch({ installRoot: root })
  const command = await existingPath(join(root, 'whimbox_app.exe'), '奇想盒应用 whimbox_app.exe')
  return { root, directory: join(root, 'configs'), file: configurationFile, command, additionalPrograms: [backend.command],
    confirmOpen: true }
}

function nativeSteps(contents: string) {
  const json = contents.replace(/^\uFEFF/u, '')
  const config = JSON.parse(json)
  const section: unknown = config?.[stepSection]
  if (!section || typeof section !== 'object' || Array.isArray(section)) return { json, steps: [] }
  const revision = createHash('sha256').update(contents).digest('hex')
  const steps = Object.entries(section).flatMap(([name, entry]) => {
    if (!/^step_[a-z0-9_]+$/u.test(name) || (entry?.value !== 'true' && entry?.value !== 'false')) return []
    const label = typeof entry.description === 'string' && entry.description.trim() ? entry.description : name
    return [{ name, value: `${revision}:${name}`, label: `${label} · ${entry.value === 'true' ? '已启用' : '已停用'}` }]
  })
  return { json, steps }
}

async function whimboxStepOptions(config: Input) {
  const location = await whimboxNativeConfiguration(config)
  const { steps } = nativeSteps(await readNativeConfigurationFile({ ...location, file: configurationFile }))
  return steps.map(({ value, label }) => ({ value, label }))
}

const installRoot = (config: Readonly<Input>) => requiredText(config, 'installRoot', '奇想盒安装目录')

export function editWhimboxStep(contents: string, input: Input) {
  const { json, steps } = nativeSteps(contents)
  const step = steps.find(option => option.value === input.step)
  if (!step) throw new Error('奇想盒原生配置已变更，请重新选择一条龙步骤')
  if (input.state !== 'enabled' && input.state !== 'disabled') throw new Error('一条龙步骤状态无效')
  const updated = applyEdits(json, modify(json, [stepSection, step.name, 'value'], input.state === 'enabled' ? 'true' : 'false', {}))
  return (contents.startsWith('\uFEFF') ? '\uFEFF' : '') + updated
}


async function runWhimbox(script: Script, options: RunOptions, config: Input) {
  options.signal.throwIfAborted()
  const { logs, ...launch } = await whimboxLaunch(config)
  const processScript: Script = { ...script, ...launch, env: { ...script.env, ...launch.env } }
  const log = new WhimboxLog(event => options.task?.(event))
  const useAdmin = config.useAdmin !== false && process.platform === 'win32' && !await isElevated()
  const runOptions = useAdmin ? { ...options, launchProcess: elevatedLauncher(processScript) } : options
  await runObservedProcess(processScript, runOptions, logs, {
    consume(line, source) { if (source === 'file') log.line(line) },
    get complete() { return log.complete },
    finish(processError) {
      const verdict = log.verdict()
      log.settle(verdict)
      try { options.result?.(log.result(verdict)) } catch (error) { options.log(`奇想盒结果无法上报：${error instanceof Error ? error.message : String(error)}`) }
      if (verdict.status === 'success') return
      if (verdict.status === 'early' && processError) throw new Error(`${verdict.message}（${processError instanceof Error ? processError.message : String(processError)}）`, { cause: processError })
      throw new Error(verdict.message)
    },
  }, true)
}

const managedSource = { key: 'configSource', equals: 'managed' }

/** The backend and the app both read the configuration; neither may run while a crashed run's changes are undone. */
async function whimboxIdle(root: string) {
  for (const command of [join(root, 'python-embedded', 'python.exe'), join(root, 'whimbox_app.exe')]) {
    await assertWindowsProgramIdle(command, AbortSignal.timeout(10_000))
  }
}

export const whimbox: AdapterSpec = {
  id: 'whimbox', title: '无限暖暖 · 奇想盒无头一条龙', group: '游戏专项', supports: windowsOnly,
  description: '用奇想盒内置 Python 启动原生一条龙。可沿用原生配置，或给单个托管账号选择流程与参数。奇想盒后端需管理员权限，可在托管设置中控制提权。',
  runDefaults: { attempts: 3, idleMinutes: 30 },
  gameClock: serverClock('国服', 8, 4),
  targets: { supports: [{ kind: 'pc', launch: 'script' }, { kind: 'other' }], perAccount: false },
  notices: [{ key: 'update-failed', title: '奇想盒后端更新失败', level: 'warning' }],
  exceptions: [{
    kind: 'target.self-launch', summary: '游戏由奇想盒一条龙按自己配置的路径启动，所选游戏配置只用于互斥和关闭',
    reason: '奇想盒一条龙自己启动游戏，并在轮换账号时重启游戏，宿主无法代替', scope: ['pc'],
  }, {
    kind: 'option.local-format', summary: '账号的流程与任务参数从奇想盒包内的资源文件读取，奇想盒更新后可能暂时读不出来',
    reason: '读取奇想盒内置 Python 包中的资源文件', scope: ['whimbox.account.settings'],
  }],
  optionSources: {
    'whimbox.native.steps': {
      cache: { key: ({ config }) => installRoot(config), watch: ({ config }) => [join(installRoot(config), 'configs', configurationFile)] },
      resolve: ({ config }) => whimboxStepOptions(config),
    },
    'whimbox.account.settings': {
      output: 'schema', localFormat: true,
      cache: { key: ({ config }) => installRoot(config), watch: ({ config }) => whimboxCatalogFiles(installRoot(config)) },
      resolve: async ({ config }) => whimboxSettingsSchema(await whimboxCatalog(installRoot(config))),
    },
  },
  isolation: { mode: 'managed', async idle(files) {
    try {
      for (const root of new Set(files.map(file => dirname(dirname(file))))) await whimboxIdle(root)
      return true
    } catch (error) { return error instanceof Error ? error.message : String(error) }
  } },
  scriptFields: [
    directoryField('installRoot', '奇想盒安装目录'),
    { key: 'useAdmin', label: '以管理员运行奇想盒后端', kind: 'boolean', default: true,
      hint: '奇想盒后端需要管理员权限。AUTO-MASC 未以管理员运行时，每次启动会弹出系统授权窗口。' },
    { key: 'takeoverUpdate', label: '运行前更新后端', kind: 'boolean', default: false,
      hint: '运行前检查奇想盒官方发行版，有新版时下载并安装后端（校验 SHA256，不更新 app）。更新前需关闭奇想盒 app。' },
  ],
  accountFields: [
    { key: 'configSource', label: '一条龙配置来源', level: 2, kind: 'select', default: 'native', plannable: true, options: [
      { value: 'native', label: '沿用奇想盒原生配置' }, { value: 'managed', label: 'AUTO-MASC 账号配置' },
    ] },
    { key: 'runAllAccounts', label: '运行全部原生账号', level: 3, kind: 'boolean', default: false, plannable: true, visibleWhen: managedSource },
    { key: 'oneDragon', label: '流程与任务参数', level: 2, kind: 'json-object', source: 'whimbox.account.settings', sourceBy: 'scriptId',
      plannable: true, visibleWhen: managedSource, hint: '更改仅用于本轮运行。可以让奇想盒继续使用原生设置中的未覆盖项目。' },
  ],
  async prepareAccount(script, input, previous) {
    const config = script.adapterConfig as Input ?? {}
    await validateWhimboxAccount(requiredText(config, 'installRoot', '奇想盒安装目录'), input)
    return input.configSource === 'managed' ? input : {
      ...input, ...(previous?.oneDragon !== undefined && { oneDragon: previous.oneDragon }),
      ...(previous?.runAllAccounts !== undefined && { runAllAccounts: previous.runAllAccounts }),
    }
  },
  detailComponents: script => [
    { type: 'form', title: '奇想盒内置步骤', action: 'whimbox.native.edit', fixed: { scriptId: script.id },
      fields: [
        { key: 'step', label: '一条龙步骤', kind: 'select', required: true, source: 'whimbox.native.steps', sourceBy: 'scriptId' },
        { key: 'state', label: '步骤状态', kind: 'select', required: true,
          options: [{ value: 'enabled', label: '启用' }, { value: 'disabled', label: '停用' }] },
        { key: 'confirmed', label: '确认保存到奇想盒原生配置', kind: 'boolean',
          hint: '使用此安装的账号会沿用这一设置。保存时会备份原配置。' },
      ],
      result: true, submitLabel: '保存原生步骤',
    },
    ...nativeConfigurationComponents('whimbox', script, { confirmOpen: '允许奇想盒按原生设置启动，原生自启动配置可能直接开始一条龙' }),
  ],
  prepare: async input => {
    for (const key of ['useAdmin', 'takeoverUpdate']) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error(`${key} 必须是开关`)
    }
    const config = { installRoot: await existingPath(requiredText(input, 'installRoot', '奇想盒安装目录'), '奇想盒安装目录', true),
      useAdmin: input.useAdmin !== false, takeoverUpdate: input.takeoverUpdate === true }
    await whimboxLaunch(config)
    return config
  },
  async run(script, options) {
    options.signal.throwIfAborted()
    const managed = options.files
    if (!managed) throw new Error('宿主未提供托管文件会话，无法写入奇想盒一条龙配置，请更新 AUTO-MASC')
    const config = script.adapterConfig as Input ?? {}
    // Plannable account fields come from the merged run snapshot: a plan may switch an account to managed for one day.
    const account = script.accountConfig as Input ?? {}
    const managedRun = whimboxConfigSource(account) === 'managed'
    const launch = await whimboxLaunch(config)
    const root = launch.cwd
    const source = { root, directory: join(root, 'configs'), file: configurationFile }
    const idle = () => whimboxIdle(root)
    if (config.takeoverUpdate !== true) await assertInstallation(root)
    if (config.takeoverUpdate === true) {
      await idle()
      options.log('检查奇想盒后端更新')
      try {
        options.log(await ensureBackendUpdated(root, options.signal))
      } catch (error) {
        options.signal.throwIfAborted()
        await assertInstallation(root)
        const message = `奇想盒后端更新失败，沿用当前版本：${error instanceof Error ? error.message : String(error)}`
        options.log(message)
        options.notice?.({ key: 'update-failed', title: '奇想盒后端更新失败', body: message.slice(0, 500) })
      }
    }
    await assertInstallation(root)
    if (!managedRun) return runWhimbox(script, options, config)
    const catalog = await whimboxCatalog(root)
    await idle()
    const leaves = whimboxConfigLeaves(catalog, await readNativeConfigurationFile(source), account)
    if (leaves.length) await managed.patch(join(source.directory, configurationFile), leaves)
    await runWhimbox(script, options, config)
  },
}
