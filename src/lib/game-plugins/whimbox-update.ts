import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { access, cp, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { NetworkClient } from '@auto-mas/plugin-sdk/server/network'
import type { InstallationProvider, InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { assertWindowsProgramIdle, existingPath } from '@auto-mas/plugin-sdk/server/native-program'
import { runLogger } from '@auto-mas/plugin-sdk/server/logging'

/** 奇想盒的脚本程序类型。 */
export const whimboxKind = 'whimbox'
const repository = 'nikkigallery/Whimbox'
export const recoveryHint = '奇想盒后端安装尚未确认完成。请关闭奇想盒 app 和后端，在「脚本程序」页重新更新奇想盒，MASuzuran 会先恢复更新前的版本，再重新安装。'

type Folder = Pick<InstallationSnapshot, 'path'>

/** The folder of the selected script program. */
export function whimboxRoot(installation: Folder | undefined) {
  if (!installation?.path) throw new Error('请选择奇想盒（在「脚本程序」页登记）')
  return installation.path
}

/** The backend and the app both read the configuration and keep the backend's files open. */
export const whimboxPrograms = (root: string) => [join(root, 'python-embedded', 'python.exe'), join(root, 'whimbox_app.exe')]

export async function whimboxIdle(root: string, signal = AbortSignal.timeout(10_000)) {
  for (const command of whimboxPrograms(root)) await assertWindowsProgramIdle(command, signal)
}

const exists = (path: string) => access(path).then(() => true, () => false)
const pendingMarker = (root: string) => join(root, 'python-embedded', '.mas-update-pending')

/** The three files upstream's own app checks before it considers the backend installed. */
export async function assertInstallation(root: string) {
  for (const [path, label] of [[join(root, 'whimbox_app.exe'), 'whimbox_app.exe'], [join(root, 'python-embedded', 'python.exe'), '内置 Python'],
    [join(root, 'python-embedded', 'Lib', 'site-packages', 'whimbox'), '奇想盒后端（site-packages/whimbox）']] as const) {
    if (!await exists(path)) throw new Error(`奇想盒安装不完整，缺少${label}。请先在奇想盒 app 内完成初始化`)
  }
  if (await exists(pendingMarker(root))) throw new Error(recoveryHint)
}

type Version = number[]
function parseVersion(text: string): Version {
  const value = text.trim().replace(/^v/iu, '')
  if (!/^\d+(?:\.\d+){0,3}$/u.test(value)) throw new Error(`奇想盒最新发行版不是正式版（${text.slice(0, 40)}）`)
  return value.split('.').map(Number)
}
function compare(left: Version, right: Version) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

async function python(root: string, args: string[], signal: AbortSignal, timeout = 30_000): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => execFile(join(root, 'python-embedded', 'python.exe'), ['-I', '-B', ...args],
    { cwd: root, windowsHide: true, signal, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    (error, stdout) => {
      if (!error) return resolve(stdout.trim())
      if (signal.aborted) return reject(signal.reason)
      reject(new Error('奇想盒内置 Python 执行失败，请检查目录写入权限或在 app 内修复后端', { cause: error }))
    }))
}

const installedVersion = async (root: string, signal: AbortSignal) =>
  parseVersion(await python(root, ['-c', "import importlib.metadata as m; print(m.version('whimbox'))"], signal))

/** The backend version from its package folder, read without starting the bundled Python. */
async function packagedVersion(root: string) {
  const names = await readdir(join(root, 'python-embedded', 'Lib', 'site-packages')).catch(() => [])
  return names.map(name => /^whimbox-(\d+(?:\.\d+){0,3})\.dist-info$/iu.exec(name)?.[1]).find(Boolean)
}

async function selectWheel(network: NetworkClient, signal: AbortSignal) {
  const response = await network.fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'auto-masc-whimbox-adapter' }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  })
  if (!response.ok) throw new Error(`读取奇想盒发行信息失败 (${response.status})`)
  const release = await response.json() as { tag_name?: unknown; prerelease?: unknown; draft?: unknown; assets?: { name?: unknown; digest?: unknown }[] }
  const tag = release.tag_name
  if (typeof tag !== 'string' || release.prerelease || release.draft) throw new Error('奇想盒最新发行版不是正式版')
  const version = parseVersion(tag)
  for (const asset of release.assets ?? []) {
    const name = asset.name
    const match = typeof name === 'string' ? /^whimbox-(\d+(?:\.\d+){0,3})-py3-none-any\.whl$/iu.exec(name) : null
    if (!match || compare(parseVersion(match[1]), version) !== 0) continue
    const digest = typeof asset.digest === 'string' ? /^sha256:([0-9a-f]{64})$/iu.exec(asset.digest) : null
    if (!digest) throw new Error('奇想盒官方更新包缺少 SHA256 校验信息，请在 app 内更新')
    return { version, tag, name: name as string, digest: digest[1].toLowerCase(),
      url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name as string)}` }
  }
  throw new Error('奇想盒正式版没有可安装的后端更新包')
}

async function download(network: NetworkClient, url: string, file: string, digest: string, signal: AbortSignal) {
  const response = await network.fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]), redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`下载奇想盒更新包失败 (${response.status})`)
  const hash = createHash('sha256')
  const body = Readable.fromWeb(response.body as never)
  body.on('data', chunk => hash.update(chunk))
  await pipeline(body, createWriteStream(file), { signal })
  if (hash.digest('hex') !== digest) throw new Error('奇想盒更新包校验失败，请重新更新')
}

const backendFolder = (root: string) => join(root, 'python-embedded')
const backupFolder = (root: string) => join(root, 'python-embedded.masc-backup')
const discard = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

/** A stopped pip lets go of its files a moment after it is gone. */
async function move(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try { return await rename(from, to) } catch (error) {
      if (attempt === 10 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
}

/** Puts the backend from before the update back. The program files keep their place, which pip's launchers depend on. */
async function restoreBackend(root: string) {
  const broken = `${backendFolder(root)}.masc-broken`
  await discard(broken)
  if (await exists(backendFolder(root))) await move(backendFolder(root), broken)
  await move(backupFolder(root), backendFolder(root))
  await discard(broken).catch(() => {})
}

/** Finishes what an interrupted update left: an unconfirmed install returns to the version before it. */
export async function recoverBackend(root: string, log: (line: string) => void) {
  await discard(`${backupFolder(root)}.tmp`)
  if (await exists(backupFolder(root))) {
    if (await exists(backendFolder(root)) && !await exists(pendingMarker(root))) await discard(backupFolder(root))
    else {
      await restoreBackend(root)
      log('上次更新奇想盒后端时中断，已恢复更新前的版本')
    }
  }
  if (await exists(backendFolder(root))) await discard(`${backendFolder(root)}.masc-broken`)
}

/**
 * Runs `install`, which changes the installed backend in place, with a copy of the whole Python folder at hand: a failure
 * puts the copy back. The marker tells an interrupted install from a finished one.
 */
export async function replaceBackend(root: string, tag: string, install: () => Promise<void>) {
  const copy = `${backupFolder(root)}.tmp`
  try {
    await cp(backendFolder(root), copy, { recursive: true })
    await move(copy, backupFolder(root))
  } catch (error) {
    await discard(copy).catch(() => {})
    throw new Error('无法备份奇想盒后端，没有更新。请检查磁盘空间和目录权限', { cause: error })
  }
  try {
    await writeFile(pendingMarker(root), tag, 'utf8')
    await install()
    await unlink(pendingMarker(root))
  } catch (error) {
    try { await restoreBackend(root) } catch (failure) {
      throw new Error(`奇想盒后端更新失败，也未能恢复更新前的版本。请关闭奇想盒 app 和后端后重新更新，届时会先恢复`, { cause: new AggregateError([error, failure]) })
    }
    throw error
  }
  await discard(backupFolder(root)).catch(() => {})
}

/**
 * Installs the official backend wheel. Only the GitHub release of the official repository is
 * used, and the wheel must match the SHA256 GitHub publishes. Dependencies are built into a staging folder first, so the
 * installed backend is only touched once everything is on disk.
 */
async function installBackend(network: NetworkClient, root: string, wheel: Awaited<ReturnType<typeof selectWheel>>, signal: AbortSignal) {
  const repairing = await exists(pendingMarker(root))
  const stage = await mkdtemp(join(tmpdir(), 'whimbox-update-'))
  try {
    const file = join(stage, wheel.name)
    await download(network, wheel.url, file, wheel.digest, signal)
    const packages = join(stage, 'packages')
    const index = 'https://pypi.org/simple/'
    // --isolated 让 pip 忽略环境变量，代理只能用参数传。
    const proxy = network.proxyFor(index)
    await mkdir(packages)
    await python(root, ['-m', 'pip', '--isolated', 'wheel', '--disable-pip-version-check', '--no-input', '--index-url', index,
      ...proxy ? ['--proxy', proxy] : [], '--wheel-dir', packages, file], signal, 10 * 60_000)
    signal.throwIfAborted()
    await replaceBackend(root, wheel.tag, async () => {
      await python(root, ['-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', packages,
        '--only-binary=:all:', '--upgrade', ...repairing ? ['--force-reinstall'] : [], file], signal, 10 * 60_000)
      if (compare(await installedVersion(root, signal), wheel.version) !== 0) throw new Error('安装后的奇想盒后端版本与更新包不一致')
      await python(root, ['-m', 'pip', 'check'], signal)
      await python(root, ['-c', "import importlib.util as u; assert u.find_spec('whimbox.main')"], signal)
    })
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}

async function checkBackend(network: NetworkClient, root: string, signal: AbortSignal) {
  if (!await exists(join(root, 'python-embedded', 'python.exe'))) throw new Error('奇想盒安装不完整，请先在 app 内完成初始化')
  const wheel = await selectWheel(network, signal)
  // An unconfirmed install is repaired whatever version it reports.
  const pending = await exists(pendingMarker(root))
  const current = pending ? undefined : await installedVersion(root, signal)
  const available = !current || compare(current, wheel.version) < 0
  return { wheel, check: { source: 'github' as const, current: current?.join('.'), latest: wheel.version.join('.'), available } }
}

/** The app has no release package that can be verified, so only the backend is updated. */
export const whimboxProvider: InstallationProvider = {
  label: '奇想盒', pathKind: 'directory', pathHint: '选择含 whimbox_app.exe 和 python-embedded 的目录。更新只涉及后端，app 由它自己更新。',
  async inspect(path) {
    await existingPath(join(path, 'whimbox_app.exe'), '奇想盒应用 whimbox_app.exe')
    await existingPath(join(path, 'python-embedded'), '奇想盒内置 Python 目录 python-embedded', true)
    return { name: '奇想盒', version: await packagedVersion(path) }
  },
  // Upstream only publishes an installer that needs administrator rights; the app then sets up the backend on its first start.
  catalog: process.platform === 'win32' ? [{ id: 'whimbox', label: '奇想盒', description: '无限暖暖自动化',
    github: { repository, asset: name => /^whimbox_app-setup-[\d.]+\.exe$/iu.test(name) },
    setup: { note: '在安装程序中选择安装目录并完成安装，再打开奇想盒，按提示完成初始化后关闭它。然后回到这里填写安装目录。' } }] : [],
  updater: {
    sources: ['github'],
    async check(_installation, context) { return (await checkBackend(context.network, context.root, context.signal)).check },
    async update(_installation, context) {
      if (await exists(backupFolder(context.root)) || await exists(`${backupFolder(context.root)}.tmp`)) {
        await whimboxIdle(context.root, context.signal)
        await recoverBackend(context.root, runLogger(context).warn)
      }
      const { wheel, check } = await checkBackend(context.network, context.root, context.signal)
      if (!check.available) return { ...check, updated: false }
      await whimboxIdle(context.root, context.signal)
      runLogger(context).info(`下载并安装奇想盒后端 ${check.latest}`)
      await installBackend(context.network, context.root, wheel, context.signal)
      return { ...check, updated: true }
    },
  },
}
