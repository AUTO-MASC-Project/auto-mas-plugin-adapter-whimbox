import { createHash } from 'node:crypto'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import { serverClock } from '@auto-mas/plugin-sdk/server/game-clock'
import { closeRunningPrograms, existingPath, runObservedProcess, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { nativeConfigurationComponents, readNativeConfigurationFile, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import { errorText, runLogger, type RunLogger } from '@auto-mas/plugin-sdk/server/logging'
import { WhimboxLog } from './whimbox-log.ts'
import { elevatedLauncher, isElevated } from './whimbox-elevate.ts'
import { assertInstallation, whimboxIdle, whimboxKind, whimboxPrograms, whimboxRoot } from './whimbox-update.ts'
import { validateWhimboxAccount, whimboxCatalog, whimboxCatalogFiles, whimboxConfigLeaves, whimboxSettingsSchema } from './whimbox-settings.ts'

const configurationFile = 'config.json'
const stepSection = 'OneDragonDefaultSteps'

type Folder = Pick<InstallationSnapshot, 'path'> | undefined

async function whimboxLaunch(cwd: string) {
  const pythonRoot = join(cwd, 'python-embedded')
  const command = await existingPath(join(pythonRoot, 'python.exe'), '奇想盒内置 Python')
  return {
    command, cwd, args: ['-s', '-m', 'whimbox.main', 'startOneDragon'],
    env: { PYTHONHOME: pythonRoot, PATH: `${pythonRoot}${delimiter}${process.env.PATH ?? ''}` },
    logs: { directory: join(cwd, 'logs'), filenames: /^whimbox-\d{4}-\d{2}-\d{2}\.log$/u },
  }
}

export async function whimboxNativeConfiguration(_config: Input, _input: Input, installation: Folder): Promise<NativeConfigurationSource> {
  const root = whimboxRoot(installation)
  const backend = await whimboxLaunch(root)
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

async function whimboxStepOptions(installation: Folder) {
  const location = await whimboxNativeConfiguration({}, {}, installation)
  const { steps } = nativeSteps(await readNativeConfigurationFile({ ...location, file: configurationFile }))
  return steps.map(({ value, label }) => ({ value, label }))
}

const installRoot = ({ installation }: OptionContext) => whimboxRoot(installation)

export function editWhimboxStep(contents: string, input: Input) {
  const { json, steps } = nativeSteps(contents)
  const step = steps.find(option => option.value === input.step)
  if (!step) throw new Error('奇想盒原生配置已变更，请重新选择一条龙步骤')
  if (input.state !== 'enabled' && input.state !== 'disabled') throw new Error('一条龙步骤状态无效')
  const updated = applyEdits(json, modify(json, [stepSection, step.name, 'value'], input.state === 'enabled' ? 'true' : 'false', {}))
  return (contents.startsWith('\uFEFF') ? '\uFEFF' : '') + updated
}


/** Whimbox starts the game through the 叠纸启动器 only, by the full path of its `launcher.exe`. */
function gameLauncher({ target }: RunOptions, logger: RunLogger) {
  if (target?.kind !== 'pc') return undefined
  const { executable = '' } = target.game
  const launcher = isAbsolute(executable) && /[\\/]launcher\.exe$/iu.test(executable) ? executable : undefined
  if (!launcher) logger.warn('所选游戏配置的启动程序不是叠纸启动器 launcher.exe，沿用奇想盒自己的启动器路径')
  if (target.game.args.length) logger.warn('奇想盒不接收游戏启动参数，游戏配置中的参数未使用')
  return launcher
}

async function runWhimbox(script: Script, options: RunOptions, root: string) {
  options.signal.throwIfAborted()
  const { logs, ...launch } = await whimboxLaunch(root)
  const config = script.adapterConfig as Input ?? {}
  const processScript: Script = { ...script, ...launch, env: { ...script.env, ...launch.env } }
  const logger = runLogger(options)
  const log = new WhimboxLog(event => options.task?.(event))
  const useAdmin = config.useAdmin !== false && process.platform === 'win32' && !await isElevated()
  if (useAdmin) logger.debug('当前不是管理员，奇想盒将以管理员权限启动')
  const runOptions = useAdmin ? { ...options, launchProcess: elevatedLauncher(processScript) } : options
  await runObservedProcess(processScript, runOptions, logs, {
    consume(line, source) { if (source === 'file') log.line(line) },
    get complete() { return log.complete },
    finish(processError) {
      const verdict = log.verdict()
      log.settle(verdict)
      try { options.result?.(log.result(verdict)) } catch (error) { logger.warn(`奇想盒结果无法上报：${errorText(error)}`) }
      if (verdict.status === 'success') return
      if (verdict.status === 'early' && processError) throw new Error(`${verdict.message}（${processError instanceof Error ? processError.message : String(processError)}）`, { cause: processError })
      throw new Error(verdict.message)
    },
  }, { closeOnCompletion: true })
}

export const whimbox: AdapterSpec = {
  id: 'whimbox', title: '无限暖暖 · 奇想盒无头一条龙', group: '游戏专项', supports: windowsOnly,
  description: '用奇想盒内置 Python 启动原生一条龙。奇想盒自身配置是模板，账号里填写的流程与参数在本轮运行时覆盖，留空沿用奇想盒；每次运行都会开启「完成后关闭游戏」。奇想盒后端需管理员权限，可在托管设置中控制提权。',
  installation: { kinds: [whimboxKind], required: true },
  runDefaults: { attempts: 3, idleMinutes: 30 },
  gameClock: serverClock('国服', 8, 4),
  targets: { supports: [{ kind: 'pc', launch: 'script' }, { kind: 'other' }], games: ['infinity-nikki'], perAccount: false },
  exceptions: [{
    kind: 'target.self-launch', summary: '游戏由奇想盒一条龙经叠纸启动器启动。MASuzuran 把游戏配置中 launcher.exe 的路径交给它，启动参数无法交接',
    reason: '奇想盒一条龙自己启动游戏，并在轮换账号时重启游戏，宿主无法代替', scope: ['pc'],
  }, {
    kind: 'option.local-format', summary: '账号的流程与任务参数从奇想盒包内的资源文件读取，奇想盒更新后可能暂时读不出来',
    reason: '读取奇想盒内置 Python 包中的资源文件', scope: ['whimbox.account.settings'],
  }],
  optionSources: {
    'whimbox.native.steps': {
      cache: { key: installRoot, watch: context => [join(installRoot(context), 'configs', configurationFile)] },
      resolve: ({ installation }) => whimboxStepOptions(installation),
    },
    'whimbox.account.settings': {
      output: 'schema', localFormat: true,
      cache: { key: installRoot, watch: context => whimboxCatalogFiles(installRoot(context)) },
      resolve: async context => whimboxSettingsSchema(await whimboxCatalog(installRoot(context))),
    },
  },
  isolation: { mode: 'managed', async idle(files) {
    try {
      for (const root of new Set(files.map(file => dirname(dirname(file))))) await whimboxIdle(root)
      return true
    } catch (error) { return error instanceof Error ? error.message : String(error) }
  } },
  scriptFields: [
    { key: 'useAdmin', label: '以管理员运行奇想盒后端', kind: 'boolean', default: true,
      hint: '奇想盒后端需要管理员权限。MASuzuran 未以管理员运行时，每次启动会弹出系统授权窗口。' },
  ],
  accountFields: [
    { key: 'runAllAccounts', label: '运行全部原生账号', level: 3, kind: 'boolean', inherit: '沿用奇想盒', plannable: true },
    { key: 'oneDragon', label: '流程与任务参数', level: 2, kind: 'json-object', source: 'whimbox.account.settings', sourceBy: 'scriptId',
      plannable: true, hint: '填写的项在本轮运行时覆盖奇想盒中的设置，留空沿用' },
  ],
  async prepareAccount(script, input) {
    await validateWhimboxAccount(whimboxRoot(script.installation), input)
    return input
  },
  detailComponents: script => [
    { type: 'form', title: '奇想盒内置步骤', action: 'whimbox.native.edit', fixed: { scriptId: script.id },
      fields: [
        { key: 'step', label: '一条龙步骤', kind: 'select', required: true, source: 'whimbox.native.steps', sourceBy: 'scriptId' },
        { key: 'state', label: '步骤状态', kind: 'select', required: true,
          options: [{ value: 'enabled', label: '启用' }, { value: 'disabled', label: '停用' }] },
        { key: 'confirmed', label: '确认保存到奇想盒原生配置', kind: 'boolean',
          hint: '这是账号运行时的模板，账号未覆盖该步骤时沿用这一设置。保存时会备份原配置。' },
      ],
      result: true, submitLabel: '保存原生步骤',
    },
    ...nativeConfigurationComponents('whimbox', script, { confirmOpen: '允许奇想盒按原生设置启动，原生自启动配置可能直接开始一条龙' }),
  ],
  prepare: async (input, _previous, context) => {
    await whimboxLaunch(whimboxRoot(context?.installation))
    return { useAdmin: input.useAdmin !== false }
  },
  async run(script, options) {
    options.signal.throwIfAborted()
    const managed = options.files
    if (!managed) throw new Error('宿主未提供托管文件会话，无法写入奇想盒一条龙配置，请更新 MASuzuran')
    // Plannable account fields come from the merged run snapshot: a plan may override a setting for one day.
    const account = script.accountConfig as Input ?? {}
    const root = whimboxRoot(script.installation)
    const source = { root, directory: join(root, 'configs'), file: configurationFile }
    await assertInstallation(root)
    // `configs/config.json` is the template, read fresh each run; the account's settings overlay it for this run only.
    const catalog = await whimboxCatalog(root)
    const logger = runLogger(options)
    await closeRunningPrograms(whimboxPrograms(root), { signal: options.signal, logger, executionTarget: script.executionTarget })
    const leaves = whimboxConfigLeaves(catalog, await readNativeConfigurationFile(source), account, logger.warn, gameLauncher(options, logger))
    if (leaves.length) await managed.patch(join(source.directory, configurationFile), leaves)
    logger.debug(`奇想盒一条龙配置：临时覆盖 ${leaves.length} 项，运行结束后还原`)
    await runWhimbox(script, options, root)
  },
}
