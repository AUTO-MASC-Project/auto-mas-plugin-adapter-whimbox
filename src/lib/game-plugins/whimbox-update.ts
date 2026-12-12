import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const repository = 'nikkigallery/Whimbox'
export const recoveryHint = '奇想盒后端安装尚未确认完成。请关闭奇想盒 app 和后端，开启托管的「运行前更新后端」后重新运行，由 AUTO-MASC 完成安装与校验。'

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
    async (error, stdout) => {
      if (!error) return resolve(stdout.trim())
      if (signal.aborted) return reject(signal.reason)
      if (await exists(pendingMarker(root))) return reject(new Error(recoveryHint))
      reject(new Error('奇想盒内置 Python 执行失败，请检查目录写入权限或在 app 内修复后端', { cause: error }))
    }))
}

const installedVersion = async (root: string, signal: AbortSignal) =>
  parseVersion(await python(root, ['-c', "import importlib.metadata as m; print(m.version('whimbox'))"], signal))

async function selectWheel(signal: AbortSignal) {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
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

async function download(url: string, file: string, digest: string, signal: AbortSignal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]), redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`下载奇想盒更新包失败 (${response.status})`)
  const hash = createHash('sha256')
  const body = Readable.fromWeb(response.body as never)
  body.on('data', chunk => hash.update(chunk))
  await pipeline(body, createWriteStream(file), { signal })
  if (hash.digest('hex') !== digest) throw new Error('奇想盒更新包校验失败，请重新运行下载')
}

/**
 * Installs the official backend wheel when a newer release exists. Only the GitHub release of the official repository is
 * used, and the wheel must match the SHA256 GitHub publishes. Dependencies are built into a staging folder first, so the
 * installed backend is only touched once everything is on disk. A marker file records an unconfirmed install.
 */
export async function ensureBackendUpdated(root: string, signal: AbortSignal): Promise<string> {
  if (!await exists(join(root, 'whimbox_app.exe')) || !await exists(join(root, 'python-embedded', 'python.exe'))) {
    throw new Error('奇想盒安装不完整，请先在 app 内完成初始化')
  }
  const wheel = await selectWheel(signal)
  const marker = pendingMarker(root)
  const repairing = await exists(marker)
  if (!repairing) {
    const current = await installedVersion(root, signal)
    if (compare(current, wheel.version) >= 0) return `奇想盒后端已是最新版本（${current.join('.')}）`
  }
  const stage = await mkdtemp(join(tmpdir(), 'whimbox-update-'))
  try {
    const file = join(stage, wheel.name)
    await download(wheel.url, file, wheel.digest, signal)
    const packages = join(stage, 'packages')
    await mkdir(packages)
    await python(root, ['-m', 'pip', '--isolated', 'wheel', '--disable-pip-version-check', '--no-input', '--index-url', 'https://pypi.org/simple/',
      '--wheel-dir', packages, file], signal, 10 * 60_000)
    signal.throwIfAborted()
    await writeFile(marker, wheel.tag, 'utf8')
    await python(root, ['-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', packages,
      '--only-binary=:all:', '--upgrade', ...repairing ? ['--force-reinstall'] : [], file], signal, 10 * 60_000)
    if (compare(await installedVersion(root, signal), wheel.version) !== 0) throw new Error(recoveryHint)
    await python(root, ['-m', 'pip', 'check'], signal)
    await python(root, ['-c', "import importlib.util as u; assert u.find_spec('whimbox.main')"], signal)
    await unlink(marker)
    return `奇想盒后端已更新至 ${wheel.version.join('.')}`
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}
