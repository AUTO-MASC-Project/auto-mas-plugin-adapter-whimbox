import { createHash } from 'node:crypto'
import { delimiter, join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, directoryField, existingPath, nativeAdapter, requiredText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { nativeConfigurationComponents, readNativeConfigurationFile, restoreNativeConfigurationOverlay,
  type NativeConfigurationSource, withNativeConfigurationOverlay } from '../../shared/game-plugins/native-config.ts'
import { materializeWhimboxConfig, validateWhimboxAccount, whimboxCatalog } from './whimbox-settings.ts'

const configurationFile = 'config.json'
const stepSection = 'OneDragonDefaultSteps'

async function whimboxLaunch(config: Input) {
  const cwd = requiredText(config, 'installRoot', '奇想盒安装目录')
  const pythonRoot = join(cwd, 'python-embedded')
  const command = await existingPath(join(pythonRoot, 'python.exe'), '奇想盒内置 Python')
  return {
    command, cwd, args: ['-s', '-m', 'whimbox.main', 'startOneDragon'],
    env: { PYTHONHOME: pythonRoot, PATH: `${pythonRoot}${delimiter}${process.env.PATH ?? ''}` },
    logs: { directory: join(cwd, 'logs'), filenames: /^whimbox-\d{4}-\d{2}-\d{2}\.log$/u,
      success: /任务结果如下[：:]/u, terminal: /任务结束，程序退出/u, failure: /请用管理员权限运行/u },
  }
}

export async function whimboxNativeConfiguration(input: Input): Promise<NativeConfigurationSource> {
  const root = await existingPath(requiredText(input, 'installRoot', '奇想盒安装目录'), '奇想盒安装目录', true)
  const backend = await whimboxLaunch({ installRoot: root })
  const command = await existingPath(join(root, 'whimbox_app.exe'), '奇想盒应用 whimbox_app.exe')
  return { root, directory: join(root, 'configs'), file: configurationFile, command, additionalPrograms: [backend.command],
    confirmOpen: true, managedOverlay: true }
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

export async function whimboxStepOptions(config: Input) {
  const location = await whimboxNativeConfiguration(config)
  const { steps } = nativeSteps(await readNativeConfigurationFile({ ...location, file: configurationFile }))
  return steps.map(({ value, label }) => ({ value, label }))
}

export function editWhimboxStep(contents: string, input: Input) {
  const { json, steps } = nativeSteps(contents)
  const step = steps.find(option => option.value === input.step)
  if (!step) throw new Error('奇想盒原生配置已变更，请重新选择一条龙步骤')
  if (input.state !== 'enabled' && input.state !== 'disabled') throw new Error('一条龙步骤状态无效')
  const updated = applyEdits(json, modify(json, [stepSection, step.name, 'value'], input.state === 'enabled' ? 'true' : 'false', {}))
  return (contents.startsWith('\uFEFF') ? '\uFEFF' : '') + updated
}

const runWhimbox = nativeAdapter(whimboxLaunch)
const managedSource = { key: 'configSource', equals: 'managed' }

export const whimbox: AdapterSpec = {
  id: 'whimbox', title: '无限暖暖 · 奇想盒无头一条龙', group: '游戏专项', supports: windowsOnly,
  description: '用奇想盒内置 Python 启动原生一条龙。可沿用原生配置，或给单个托管账号选择流程与参数。执行进程需管理员权限。',
  scriptFields: [directoryField('installRoot', '奇想盒安装目录')],
  accountFields: [
    { key: 'configSource', label: '一条龙配置来源', kind: 'select', default: 'native', options: [
      { value: 'native', label: '沿用奇想盒原生配置' }, { value: 'managed', label: 'AUTO-MASC 账号配置' },
    ] },
    { key: 'runAllAccounts', label: '运行全部原生账号', kind: 'boolean', default: false, visibleWhen: managedSource },
    { key: 'oneDragon', label: '流程与任务参数', kind: 'json-object', source: 'whimbox.account.settings', sourceBy: 'scriptId',
      visibleWhen: managedSource, hint: '更改仅用于本轮运行。可以让奇想盒继续使用原生设置中的未覆盖项目。' },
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
    { type: 'form', title: '撤回未恢复的运行覆盖', action: 'whimbox.overlay.restore', fixed: { scriptId: script.id }, result: true,
      submitLabel: '恢复运行前的配置', fields: [{ key: 'confirmed', label: '确认备份现有配置并恢复前一轮运行前的原生配置', kind: 'boolean' }] },
  ],
  prepare: async input => {
    const config = { installRoot: await existingPath(requiredText(input, 'installRoot', '奇想盒安装目录'), '奇想盒安装目录', true) }
    await whimboxLaunch(config)
    return config
  },
  async run(script, options) {
    options.signal.throwIfAborted()
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const launch = await whimboxLaunch(config)
    const root = launch.cwd
    const source = { root, directory: join(root, 'configs'), file: configurationFile }
    async function idle() {
      for (const command of [launch.command, join(root, 'whimbox_app.exe')]) {
        await assertWindowsProgramIdle(command, AbortSignal.timeout(10_000))
      }
    }
    if (account.configSource !== 'managed') {
      await restoreNativeConfigurationOverlay(source, idle)
      return runWhimbox(script, options)
    }
    const catalog = await whimboxCatalog(root)
    await withNativeConfigurationOverlay(source, contents => materializeWhimboxConfig(catalog, contents, account),
      () => runWhimbox(script, options), idle)
  },
}
