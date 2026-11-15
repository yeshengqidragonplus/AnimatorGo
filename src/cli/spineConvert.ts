import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { readSkeletonPart, type SpineMajor } from '../spine-format/binary/readSkeleton.ts'
import { writeSkeleton } from '../spine-format/binary/writeSkeleton.ts'
import { convertSkeleton, jsonIssues } from '../spine-convert/skel/convert.ts'
import { atlasPageNames, downgradeAtlas } from '../spine-convert/skel/atlasFormat.ts'
import { toJsonText } from '../spine-format/json/toJson.ts'
import { fromJsonText } from '../spine-format/json/fromJson.ts'
import type { ConversionIssue } from '../spine-convert/types.ts'
import { planConvertNames } from './outputNames.ts'

/**
 * Spine `.skel` 批量版本转换的命令行入口。
 *
 * ```
 * pnpm convert <输入路径> --to 4.1 [--out 目录] [--dry-run]
 * ```
 *
 * **不会覆盖输入文件** —— 默认写到 `<输入目录>_converted`。
 * 同名的图集和它每一页的贴图会一并带过去,让产物可以直接使用。贴图原样复制;图集在降级(`--to 3.8`)时
 * 从 4.0 起的新写法改成 3.8 的运行时读得了的旧写法(`spine-convert/skel/atlasFormat.ts`),升级时原样复制。
 */

const SKEL_SUFFIXES = ['.skel', '.skel.bytes']
const JSON_SUFFIX = '.json'
/** 骨架旁边同名的图集;贴图是图集每一页点名的那些,外加同名的那一张 */
const ATLAS_SUFFIXES = ['.atlas', '.atlas.txt']
const TEXTURE_SUFFIX = '.png'

type OutputFormat = 'skel' | 'json' | 'same'

interface Options {
  readonly input: string
  readonly to: SpineMajor
  readonly targetVersion: string
  readonly out: string
  readonly dryRun: boolean
  /** `same` 表示跟随输入格式 */
  readonly format: OutputFormat
}

function parseArgs(argv: readonly string[]): Options | string {
  const positional: string[] = []
  const flags = new Map<string, string>()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (key === 'dry-run') {
      flags.set(key, 'true')
      continue
    }
    const value = argv[++i]
    if (value === undefined) return `--${key} 缺少取值`
    flags.set(key, value)
  }

  const input = positional[0]
  if (input === undefined) return '缺少输入路径'
  if (!existsSync(input)) return `路径不存在:${input}`

  const to = flags.get('to')
  if (to === undefined) return '缺少 --to(目标版本,如 --to 4.1 或 --to 3.8)'
  if (!/^[34]\.\d/.test(to)) return `无法识别的目标版本:${to}`

  const major: SpineMajor = to.startsWith('3.') ? '3.8' : '4.x'
  const inputIsDir = statSync(input).isDirectory()
  const baseDir = inputIsDir ? input : dirname(input)

  const format = (flags.get('format') ?? 'same') as OutputFormat
  if (!['skel', 'json', 'same'].includes(format)) return `--format 只能是 skel / json`

  return {
    input: resolve(input),
    to: major,
    format,
    // 用户给了完整版本号(如 4.1.23)就照写,否则用该大版本的常见补丁号
    targetVersion: /^\d+\.\d+\.\d+$/.test(to) ? to : major === '3.8' ? '3.8.95' : '4.1.23',
    out: resolve(flags.get('out') ?? `${baseDir}_converted`),
    dryRun: flags.has('dry-run'),
  }
}

function isSkel(name: string): boolean {
  return SKEL_SUFFIXES.some((s) => name.endsWith(s))
}

function isJson(name: string): boolean {
  return name.endsWith(JSON_SUFFIX)
}

/** 这个文件要写成 JSON 吗 */
function writesJson(file: string, format: OutputFormat): boolean {
  return format === 'json' || (format === 'same' && isJson(file))
}

/** 骨骼文件:二进制或 JSON */
function isSkeletonFile(name: string): boolean {
  return isSkel(name) || isJson(name)
}

function collectSkelFiles(root: string): string[] {
  if (statSync(root).isFile()) return isSkeletonFile(root) ? [root] : []

  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (isSkeletonFile(entry.name)) out.push(full)
    }
  }
  walk(root)
  return out.sort()
}

/** 去掉 .skel / .skel.bytes 后缀,拿到用于配对 atlas / png 的基名 */
function skeletonBaseName(file: string): string {
  const name = basename(file)
  for (const suffix of [...SKEL_SUFFIXES, JSON_SUFFIX]) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length)
  }
  return name.slice(0, -extname(name).length)
}

interface FileResult {
  readonly file: string
  readonly from: string
  readonly to: string
  readonly status: 'converted' | 'skipped' | 'failed'
  readonly note: string
  readonly issues: readonly ConversionIssue[]
}

/** @param target 产物文件名(`planConvertNames` 定的)和撞名时的说明 */
function convertFile(file: string, options: Options, baseDir: string, target: { name: string; note: string | null }): FileResult {
  const rel = relative(baseDir, file)
  const sourceIsJson = isJson(file)

  let part
  try {
    part = sourceIsJson
      ? fromJsonText(readFileSync(file, 'utf-8'))
      : readSkeletonPart(new Uint8Array(readFileSync(file)))
  } catch (error) {
    return {
      file: rel, from: '?', to: options.targetVersion, status: 'failed',
      note: error instanceof Error ? error.message : String(error), issues: [],
    }
  }

  if (!sourceIsJson && part.failure !== null) {
    return {
      file: rel, from: part.header.version, to: options.targetVersion, status: 'failed',
      note: `解析中断于动画「${part.failure.name}」偏移 ${part.failure.offset}:${part.failure.message}`,
      issues: [],
    }
  }

  const asJson = writesJson(file, options.format)

  // 版本相同**且**格式也没变才算无事可做 —— 否则「4.1 转 4.1 但导成 JSON」会被误跳过
  if (part.header.major === options.to && asJson === sourceIsJson) {
    return {
      file: rel, from: part.header.version, to: part.header.version, status: 'skipped',
      note: '已经是目标版本与格式', issues: [],
    }
  }

  const result = convertSkeleton(part, options.to, options.targetVersion)
  const converted = result.part
  // 写成 JSON 另有 JSON 表达不了的东西(重复时间轴),与版本转换无关,同版本转格式也要报
  const issues = asJson ? [...result.issues, ...jsonIssues(converted)] : [...result.issues]

  // 图集和贴图跟着骨架走。贴图原样复制;图集的内容不随版本变,但 4.0 换了文本的写法、3.8 的运行时只认旧的 ——
  // 降级时把新写法改成旧写法(不改的话骨架转对了也加载不了)。升级不用动:4.x 的运行时两种都读。
  // 贴图不只是同名的那一张:图集分了几页的,每一页的贴图都要带上(第二页起文件名和骨架不一样)
  const base = skeletonBaseName(file)
  const companions: { source: string; name: string; text: string | null }[] = []
  for (const suffix of ATLAS_SUFFIXES) {
    const source = join(dirname(file), base + suffix)
    if (!existsSync(source)) continue
    const text = readFileSync(source, 'utf-8')
    let rewritten: string | null = null
    if (options.to === '3.8') {
      const atlas = downgradeAtlas(text)
      if (atlas.changed) {
        rewritten = atlas.text
        issues.push({ level: 'info', path: 'atlas', message: '图集是 4.0 起的新写法,3.8 的运行时读不了,已改成旧写法(内容不变)' }, ...atlas.issues)
      }
    }
    companions.push({ source, name: base + suffix, text: rewritten })
    for (const page of atlasPageNames(text)) {
      // 只带图集旁边的贴图:页名带路径的(指到别的目录)不跟着搬,免得写到输出目录外面去
      if (basename(page) !== page) continue
      const texture = join(dirname(file), page)
      if (existsSync(texture) && !companions.some((c) => c.source === texture)) companions.push({ source: texture, name: page, text: null })
    }
  }
  // 没有图集(或者图集没列出来)时,同名的贴图照旧带上
  const sameName = join(dirname(file), base + TEXTURE_SUFFIX)
  if (existsSync(sameName) && !companions.some((c) => c.source === sameName)) companions.push({ source: sameName, name: base + TEXTURE_SUFFIX, text: null })

  // 立刻回读一遍 —— 与其产出一个坏文件,不如当场失败
  let output: Uint8Array | string
  try {
    if (asJson) {
      output = toJsonText(converted)
      fromJsonText(output)
    } else {
      output = writeSkeleton(converted)
      const verify = readSkeletonPart(output)
      if (verify.failure !== null || verify.endOffset !== verify.totalBytes) {
        throw new Error(verify.failure?.message ?? '未读到文件末尾')
      }
    }
  } catch (error) {
    return {
      file: rel, from: part.header.version, to: options.targetVersion, status: 'failed',
      note: `产物自检未通过:${error instanceof Error ? error.message : String(error)}`, issues,
    }
  }

  if (!options.dryRun) {
    // 换了格式就换扩展名,否则沿用原文件名(同目录下换完撞名的另起名,见 planConvertNames)
    const targetPath = join(options.out, dirname(rel), target.name)
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, output)

    // 图集与贴图一并带过去,让产物可直接使用
    for (const companion of companions) {
      const to = join(dirname(targetPath), companion.name)
      mkdirSync(dirname(to), { recursive: true })
      if (companion.text === null) copyFileSync(companion.source, to)
      else writeFileSync(to, companion.text)
    }
  }

  return {
    file: rel, from: part.header.version, to: options.targetVersion,
    status: 'converted', note: target.note ?? '', issues,
  }
}

function report(results: readonly FileResult[], options: Options): number {
  const width = Math.max(4, ...results.map((r) => r.file.length))
  console.log('')
  for (const r of results) {
    const mark = { converted: '✅', skipped: '·', failed: '❌' }[r.status]
    const losses = r.issues.filter((i) => i.level === 'loss').length
    const approx = r.issues.filter((i) => i.level === 'approximated').length
    const tail = [
      losses > 0 ? `丢失 ${losses}` : '',
      approx > 0 ? `近似 ${approx}` : '',
      r.note,
    ].filter(Boolean).join('  ')
    console.log(`  ${mark} ${r.file.padEnd(width)}  ${r.from} → ${r.to}  ${tail}`)
  }

  // 有损项逐条列出 —— 这是本工具存在的意义之一,不能只给个数字
  const withIssues = results.filter((r) => r.issues.some((i) => i.level !== 'info'))
  if (withIssues.length > 0) {
    console.log('\n── 需要人工确认的转换损失 ──')
    for (const r of withIssues) {
      console.log(`\n  ${r.file}`)

      // 同一条说明往往命中很多条时间轴 —— 按说明归组再列出受影响的位置。
      // 逐条重复打印同一句话,只会把真正重要的信息淹掉。
      const grouped = new Map<string, { level: string; paths: string[] }>()
      for (const i of r.issues) {
        if (i.level === 'info') continue
        const g = grouped.get(i.message)
        if (g === undefined) grouped.set(i.message, { level: i.level, paths: [i.path] })
        else g.paths.push(i.path)
      }

      for (const [message, g] of grouped) {
        console.log(`    [${g.level}] ${message}`)
        const shown = g.paths.slice(0, 8).join('、')
        const more = g.paths.length > 8 ? ` 等 ${g.paths.length} 处` : ''
        console.log(`      影响 ${g.paths.length} 处:${shown}${more}`)
      }
    }
  }

  const converted = results.filter((r) => r.status === 'converted').length
  const skipped = results.filter((r) => r.status === 'skipped').length
  const failed = results.filter((r) => r.status === 'failed').length

  console.log(
    `\n合计 ${results.length} 个文件:转换 ${converted},跳过 ${skipped},失败 ${failed}` +
      (options.dryRun ? '\n(--dry-run,未写出任何文件)' : `\n输出目录:${options.out}`),
  )
  return failed > 0 ? 1 : 0
}

function main(): number {
  const parsed = parseArgs(process.argv.slice(2))
  if (typeof parsed === 'string') {
    console.error(`✗ ${parsed}\n`)
    console.error('用法:  pnpm convert <输入路径> --to <版本> [--out <目录>] [--format skel|json] [--dry-run]')
    console.error('例:    pnpm convert res/spine/3.8 --to 4.1')
    console.error('       pnpm convert res/spine --to 3.8 --out /tmp/out --dry-run')
    console.error('       pnpm convert res/spine/4.1 --to 4.1 --format json   # 转成可读的 JSON')
    return 2
  }

  const files = collectSkelFiles(parsed.input)
  if (files.length === 0) {
    console.error(`✗ ${parsed.input} 下没有找到 .skel / .skel.bytes / .json 文件`)
    return 1
  }

  const baseDir = statSync(parsed.input).isDirectory() ? parsed.input : dirname(parsed.input)
  console.log(`找到 ${files.length} 个骨骼文件,目标版本 ${parsed.targetVersion}`)

  const names = planConvertNames(files, (f) => writesJson(f, parsed.format))
  return report(files.map((f) => convertFile(f, parsed, baseDir, names.get(f)!)), parsed)
}

process.exit(main())
