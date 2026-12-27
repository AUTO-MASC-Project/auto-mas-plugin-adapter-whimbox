import { join } from 'node:path'
import { inheritsTemplate, type KeyPath } from '@auto-mas/plugin-sdk/server/adapters'
import type { SchemaNode } from '@auto-mas/plugin-sdk/server/schema'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { readNativeConfigurationFile } from '@auto-mas/plugin-sdk/server/native-config'

const stepSection = 'OneDragonDefaultSteps'
const optionSection = 'OneDragon'
const ownedOptions = new Set(['auto_start', 'change_account', 'auto_close_game'])
const materialOptions = new Set(['jihua_cost', 'jihua_cost_2', 'jihua_cost_3'])
type ConfigValue = string | number | boolean | string[]
type Entry = { label: string; initial: ConfigValue; type: 'switch' | 'number' | 'select' | 'list' | 'text'; choices: string[] }
type Catalog = { steps: Map<string, Entry>; options: Map<string, Entry>; switches: Map<string, Entry> }

function record(value: unknown): Input | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : undefined
}

function decode(source: string, label: string): Input {
  try {
    const value = record(JSON.parse(source.replace(/^\uFEFF/u, '')))
    if (value) return value
  } catch { /* Use the field label to identify the source without logging its contents. */ }
  throw new Error(`${label}不是有效的 JSON 对象`)
}

function configValue(value: unknown): value is ConfigValue {
  return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value) ||
    Array.isArray(value) && value.every(item => typeof item === 'string')
}

function entry(item: unknown, key: string, choices: string[]): Entry | undefined {
  const definition = record(item)
  const initial = definition?.value
  if (!configValue(initial)) return
  let type: Entry['type'] = choices.length ? 'select' : 'text'
  if (typeof initial === 'boolean' || typeof initial === 'string' && /^(?:true|false)$/iu.test(initial)) type = 'switch'
  if (typeof initial === 'number') type = 'number'
  if (Array.isArray(initial)) type = 'list'
  return { label: typeof definition?.description === 'string' ? definition.description : key, initial, type, choices }
}

const assetFiles = ['default_config.json', 'setting_options.json', 'material.json']

function assetsDirectory(root: string) {
  return join(root, 'python-embedded', 'Lib', 'site-packages', 'whimbox', 'assets')
}

/** The bundled resource files the catalog is read from; their changes invalidate cached account settings. */
export function whimboxCatalogFiles(root: string) {
  return assetFiles.map(file => join(assetsDirectory(root), file))
}

export async function whimboxCatalog(root: string): Promise<Catalog> {
  const directory = assetsDirectory(root)
  const [template, defaults, materials] = await Promise.all(assetFiles.map(
    async file => decode(await readNativeConfigurationFile({ root, directory, file }), file),
  )).catch(error => { throw new Error('奇想盒任务目录不可读，请先打开原生应用并完成初始化', { cause: error }) })
  const steps = new Map<string, Entry>()
  const options = new Map<string, Entry>()
  const switches = new Map<string, Entry>()
  for (const [key, value] of Object.entries(record(template[stepSection]) ?? {})) {
    const item = entry(value, key, [])
    if (/^step_[a-z0-9_]+$/u.test(key) && item?.type === 'switch') steps.set(key, item)
  }
  const materialNames = Object.keys(materials).filter(key => record(materials[key])?.jihua === true).sort()
  for (const [key, value] of Object.entries(record(template[optionSection]) ?? {})) {
    if (!/^[a-z][a-z0-9_]*$/u.test(key) || key === 'constructor') continue
    const domain = defaults[key]
    const choices = materialOptions.has(key) ? materialNames : Array.isArray(domain) ? domain.filter(item => typeof item === 'string') : []
    const item = entry(value, key, choices)
    if (item) (ownedOptions.has(key) ? switches : options).set(key, item)
  }
  if (!steps.size) throw new Error('奇想盒原生模板未声明可编辑的一条龙步骤')
  return { steps, options, switches }
}

function choices(values: [string, string][]): SchemaNode {
  return { type: 'union', list: values.map(([value, label]) => ({ type: 'const', value, meta: { description: label } })) }
}

function entrySchema(item: Entry): SchemaNode {
  // No `default` from the asset template: the form would show it as the value, while an empty entry keeps configs/config.json.
  const meta = { title: item.label }
  const values = item.choices.map(value => [value, value] as [string, string])
  if (item.type === 'switch') return { ...choices([['inherit', '沿用原生'], ['enabled', '启用'], ['disabled', '停用']]),
    meta: { ...meta, default: 'inherit' } }
  if (item.type === 'select') return { ...choices([['', '沿用原生'], ...values]), meta: { ...meta, default: '' } }
  if (item.type === 'list') return { type: 'array', inner: values.length ? choices(values) : { type: 'string' },
    meta: { ...meta, ...(values.length && { role: 'select' }) } }
  return { type: item.type === 'number' ? 'number' : 'string', meta }
}

export function whimboxSettingsSchema(catalog: Catalog): SchemaNode {
  const group = (entries: Map<string, Entry>, title: string): SchemaNode => ({
    type: 'object', meta: { title }, dict: Object.fromEntries([...entries].map(([key, item]) => [key, entrySchema(item)])),
  })
  return { type: 'object', dict: { steps: group(catalog.steps, '流程步骤'), options: group(catalog.options, '目标与参数') } }
}

function override(value: unknown, item: Entry, key: string): ConfigValue | undefined {
  // Empty overrides keep what `configs/config.json` already says.
  if (inheritsTemplate(value)) return
  if (item.type === 'switch') {
    if (value === 'inherit') return
    if (typeof value === 'boolean' || value === 'enabled' || value === 'disabled') {
      const enabled = value === true || value === 'enabled'
      return typeof item.initial === 'boolean' ? enabled : String(enabled)
    }
  }
  if (item.type === 'number' && typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (item.type === 'text' && typeof value === 'string') return value
  if (item.type === 'select' && typeof value === 'string' && item.choices.includes(value)) return value
  // A list cleared in the form inherits as well, as multiselect overrides do (docs/contracts/isolation.md §7.2).
  if (item.type === 'list' && Array.isArray(value) && !value.length) return
  if (item.type === 'list' && Array.isArray(value) && value.every(itemValue =>
    typeof itemValue === 'string' && (!item.choices.length || item.choices.includes(itemValue)))) return value
  throw new Error(`奇想盒选项「${key}」的值无效，请按当前任务目录重新选择`)
}

function accountOverrides(catalog: Catalog, account: Input) {
  const raw = account.oneDragon
  const selection = inheritsTemplate(raw) ? {} : typeof raw === 'string' ? decode(raw, '一条龙覆盖配置') : record(raw)
  if (!selection || Object.keys(selection).some(key => key !== 'steps' && key !== 'options')) throw new Error('一条龙覆盖配置格式无效')
  function build(value: unknown, entries: Map<string, Entry>) {
    const values = inheritsTemplate(value) ? {} : record(value)
    if (!values) throw new Error('一条龙步骤和参数必须分别按名称填写')
    const output = new Map<string, ConfigValue>()
    for (const [key, value] of Object.entries(values)) {
      const item = entries.get(key)
      if (!item) throw new Error(`奇想盒项目已移除选项「${key}」，请更新账号配置`)
      const result = override(value, item, key)
      if (result !== undefined) output.set(key, result)
    }
    return output
  }
  return { steps: build(selection.steps, catalog.steps), options: build(selection.options, catalog.options) }
}

/**
 * The keys of `configs/config.json` an account overrides for one run, as leaves for the host's managed patch.
 * The user's config is the template (docs/contracts/isolation.md §7): only filled account settings are written, and
 * values the template already holds produce no leaf. `launcher` is the 叠纸启动器 of the selected game. `log` reports overrides this Whimbox version has no place for.
 */
export function whimboxConfigLeaves(catalog: Catalog, original: string, account: Input, log?: (message: string) => void, launcher?: string): [KeyPath, unknown][] {
  const config = decode(original, '奇想盒原生配置')
  const { steps, options } = accountOverrides(catalog, account)
  const controls: [string, boolean, string][] = [
    // Run control, not an override: an unattended run must not leave the game open once one-dragon finishes.
    ['auto_close_game', true, '完成后关闭游戏'],
  ]
  if (typeof account.runAllAccounts === 'boolean') controls.push(['change_account', account.runAllAccounts, '运行全部原生账号'])
  for (const [key, enabled, label] of controls) {
    const item = catalog.switches.get(key)
    if (!item) {
      log?.(`奇想盒当前版本没有「${key}」选项，「${label}」未生效`)
      continue
    }
    const value = override(enabled, item, key)
    if (value !== undefined) options.set(key, value)
  }
  const leaves: [KeyPath, unknown][] = []
  function write(section: string, values: Map<string, ConfigValue>, definitions: Map<string, Entry>) {
    if (!values.size) return
    const items = record(config[section]) ?? (config[section] === undefined ? {} : null)
    if (!items) throw new Error(`奇想盒原生配置「${section}」格式无效`)
    for (const [key, value] of values) {
      const current = Object.hasOwn(items, key) ? record(items[key]) : undefined
      if (current && JSON.stringify(current.value) === JSON.stringify(value)) continue
      // An existing entry keeps its description and other fields; only its value is overridden.
      if (current) leaves.push([[section, key, 'value'], value])
      else {
        const description = definitions.get(key)?.label
        leaves.push([[section, key], description === undefined ? { value } : { description, value }])
      }
    }
  }
  if (launcher) write('Whimbox', new Map([['launcher_path', launcher]]), new Map())
  write(stepSection, steps, catalog.steps)
  write(optionSection, options, new Map([...catalog.options, ...catalog.switches]))
  return leaves
}

export async function validateWhimboxAccount(root: string, account: Input) {
  if (account.runAllAccounts !== undefined && typeof account.runAllAccounts !== 'boolean') throw new Error('运行全部原生账号必须是开关')
  accountOverrides(await whimboxCatalog(root), account)
}
