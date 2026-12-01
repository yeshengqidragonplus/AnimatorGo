import { existsSync, statSync } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { collectSkeletons, findAtlas, loadAtlas, readSkeleton, stemOf } from './skeletonInputs.ts'
import { describeClashes, planOutputNames, skeletonContentKey } from './outputNames.ts'
import { exportToUnityVat, VAT_DEFAULT_FPS } from '../spine-convert/unity/vat.ts'
import type { RenderPipeline } from '../unity/writePrefab.ts'
import type { ConversionIssue } from '../spine-convert/types.ts'
import { detectRenderPipeline, writeVatOutput } from './unityOutput.ts'

/**
 * Spine → Unity 的 VAT(顶点动画贴图)的命令行入口。
 *
 * ```
 * pnpm vat <骨架文件或目录> [--out 目录] [--ppu 100] [--atlas 图集] [--rp urp|builtin] [--skin 皮肤] [--fps 30] [--dry-run]
 * ```
 *
 * 每个骨架一个目录 `<名字>_vat/`:网格(`.asset`)、数据贴图、图集、材质、prefab(MeshRenderer + AnimatorGoVat),各带 `.meta`;
 * 着色器和 `AnimatorGoVat.cs` 拷到输出目录下 `AnimatorGoRuntime/` 一次。和 `pnpm unity` 的产物(`<名字>/`)可以放在同一个目录里。
 * 一个 VAT 只烘一套皮肤(`--skin`,不给取初始皮肤)。Unity 里的正常动画转 VAT 用 `pnpm from-unity <目录> --to vat`。
 * **不会覆盖输入** —— 默认写到 `<输入目录>_vat`。
 */

interface Options {
  readonly input: string
  readonly out: string
  readonly dryRun: boolean
  readonly ppu: number
  readonly atlas: string | null
  readonly renderPipeline: RenderPipeline | null
  readonly skin: string | null
  readonly fps: number
}

const USAGE = '用法:pnpm vat <骨架文件或目录> [--out 目录] [--ppu 100] [--atlas 图集] [--rp urp|builtin] [--skin 皮肤] [--fps 30] [--dry-run]'

function parseArgs(argv: readonly string[]): Options | string {
  const positional: string[] = []
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const key = arg.slice(2)
    if (key === 'dry-run') { flags.set(key, 'true'); continue }
    const value = argv[++i]
    if (value === undefined) return `--${key} 缺少取值`
    flags.set(key, value)
  }
  const input = positional[0]
  if (input === undefined) return '缺少输入路径'
  if (!existsSync(input)) return `路径不存在:${input}`
  const atlas = flags.get('atlas') ?? null
  if (atlas !== null && !existsSync(atlas)) return `图集不存在:${atlas}`
  const ppu = Number(flags.get('ppu') ?? '100')
  if (!Number.isFinite(ppu) || ppu <= 0) return '--ppu 要是正数'
  const fps = Number(flags.get('fps') ?? String(VAT_DEFAULT_FPS))
  if (!Number.isFinite(fps) || fps <= 0 || fps > 120) return '--fps 要在 1 到 120 之间'
  const rp = flags.get('rp') ?? null
  if (rp !== null && rp !== 'urp' && rp !== 'builtin') return '--rp 要是 urp 或 builtin'
  const resolved = resolve(input)
  const base = statSync(resolved).isDirectory() ? resolved : dirname(resolved)
  return {
    input: resolved, out: resolve(flags.get('out') ?? `${base}_vat`), dryRun: flags.has('dry-run'), ppu,
    atlas: atlas === null ? null : resolve(atlas), renderPipeline: rp as RenderPipeline | null, skin: flags.get('skin') ?? null, fps,
  }
}

const MARKS: Record<string, string> = { loss: '✗', approximated: '≈', info: 'ℹ' }
const describe = (issue: ConversionIssue) => `    ${MARKS[issue.level] ?? '·'} ${issue.path}:${issue.message}`

function main(): void {
  const parsed = parseArgs(process.argv.slice(2))
  if (typeof parsed === 'string') {
    console.error(`✗ ${parsed}\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  const files = collectSkeletons(parsed.input)
  if (files.length === 0) {
    console.error('✗ 没有找到 .skel / .skel.bytes / .json')
    process.exitCode = 1
    return
  }
  const root = statSync(parsed.input).isDirectory() ? parsed.input : dirname(parsed.input)
  const rel = (file: string) => relative(root, file).split(sep).join('/')
  const plan = planOutputNames(files, root, (file) => skeletonContentKey(file, parsed.atlas))
  const detected = detectRenderPipeline(parsed.out)
  const renderPipeline = parsed.renderPipeline ?? detected.pipeline
  console.log(`Spine → Unity VAT(顶点动画贴图),共 ${files.length} 个骨架`)
  console.log(`输出:${parsed.out}${parsed.dryRun ? '(试运行,不写文件)' : ''}`)
  console.log(`渲染管线:${renderPipeline}(${parsed.renderPipeline !== null ? '--rp 指定' : detected.from !== null ? `认自 ${detected.from}` : '输出目录不在 Unity 工程里,按默认;不对就加 --rp'})`)
  for (const line of describeClashes(plan, root, parsed.out)) console.log(line)
  console.log()

  let failed = 0
  const failedFiles = new Set<string>()
  const counts: Record<string, number> = {}
  for (const { file, name, sameAs, clashes } of plan) {
    const stem = stemOf(file)
    console.log(`  ${clashes.length > 0 ? rel(file) : basename(file)}`)
    if (sameAs !== null) {
      if (failedFiles.has(sameAs)) { failed++; console.log(`    ✗ 与 ${rel(sameAs)} 逐字节相同,它没转过去`) }
      else console.log(`    ℹ 与 ${rel(sameAs)} 逐字节相同(骨架、图集、图集页),共用 ${name}_vat/,不再烘一遍`)
      continue
    }
    if (name !== stem) console.log(`    ℹ 别的目录下有同名骨架、内容不同,产物改名为 ${name}`)
    try {
      const part = readSkeleton(file)
      if (part.failure !== null) throw new Error(`动画 "${part.failure.name}" 解析失败:${part.failure.message}`)
      const found = parsed.atlas === null ? findAtlas(file) : { path: parsed.atlas, guessed: false }
      if (found === null) throw new Error(`找不到图集(试过 ${stem}.atlas / .atlas.txt,以及去掉版本后缀)—— 用 --atlas 指定`)
      if (found.guessed) console.log(`    ℹ 图集不同名,用了 ${basename(found.path)}`)
      const { atlas, sources } = loadAtlas(found.path)
      const result = exportToUnityVat(part, atlas, sources, {
        name, pixelsPerUnit: parsed.ppu, renderPipeline, fps: parsed.fps, skipImages: parsed.dryRun, ...(parsed.skin === null ? {} : { skin: parsed.skin }),
      })
      if (!parsed.dryRun) writeVatOutput(parsed.out, name, result)
      for (const issue of result.issues) counts[issue.level] = (counts[issue.level] ?? 0) + 1
      console.log(`    → ${name}_vat/:${result.clips.length} 条动画,皮肤 "${result.skin}"`)
      for (const issue of result.issues) console.log(describe(issue))
    } catch (error) {
      failed++
      failedFiles.add(file)
      console.log(`    ✗ ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const summary = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(',')
  console.log(`\n完成:${files.length - failed}/${files.length}${summary ? `,问题 ${summary}` : ''}`)
  if (!parsed.dryRun && failed < files.length) console.log('着色器和 AnimatorGoVat.cs 在输出目录的 AnimatorGoRuntime/ 里,和产物一起放进 Unity 工程')
  if (failed > 0) process.exitCode = 1
}

main()
