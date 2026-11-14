import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { importUnity } from '../spine-convert/unity-import/readUnity.ts'
import { fromJson } from '../spine-format/json/fromJson.ts'
import { writeAtlas } from '../core/atlas.ts'
import { encodePng } from '../unity/png.ts'
import { exportToGodot } from '../spine-convert/godot/export.ts'
import { exportToCocos } from '../spine-convert/cocos/export.ts'
import { installCocosRuntime, writeCocosSkeleton } from './cocosOutput.ts'
import type { ConversionIssue } from '../spine-convert/types.ts'
import { findGodotProject, godotResDir } from './godotProject.ts'
import { detectColorSpace, readUnityDir } from './unityDir.ts'
import type { ColorSpace } from '../unity/colorSpace.ts'

/**
 * Unity 产物 → Spine / Godot / Cocos 的命令行入口。
 *
 * ```
 * pnpm from-unity <Unity 产物目录> --to godot|cocos|json [--out 目录] [--ppu 100] [--skin 初始皮肤] [--color-space linear|gamma] [--isolate auto|on|off]
 * ```
 *
 * 读一个 Unity 角色目录:正好一个 prefab(或一个 PSD Importer 导入的 `.psb` / `.psd`),加上 `.anim` + controller + 贴图 / Mesh / 材质及其 `.meta`。
 * 我们导出(`pnpm unity`)、又在 Unity 里改过的可以读;别人做的(骨骼上直接挂图、`m_IsActive` 显隐、
 * `m_Sprite` 逐帧换图)也可以读。`--ppu` 要与导出时一致;别人的角色就是想要的 Spine 像素 / Unity 单位。
 * `--skin` 不给就用 prefab 里亮着的那套皮肤。`--color-space` 不给就从目录往上找工程的设置(SkinnedMeshRenderer 的顶点色在
 * 线性工程里是线性值,读回要换算),不在工程里按 linear 并报出来。
 *
 * - `--to godot`:Godot 4 场景(`pnpm godot` 同一个写出器)
 * - `--to cocos`:Cocos Creator 3.8 的 prefab + `.anim`(`pnpm cocos` 同一个写出器;有网格 / 遮罩时运行时脚本拷到输出目录下
 *   `AnimatorGoRuntime/`,`--isolate` 同 `pnpm cocos`)。整个输出目录拷进工程 `assets/`
 * - `--to json`:Spine 4.1 JSON + `.atlas` + 贴图
 *
 * 链路是 Unity → Spine 4.1 JSON → 中转模型 → 目标;每步都有有损报告。**不会覆盖输入** —— 默认写到 `<输入目录>_<目标>`。
 */

interface Options {
  readonly input: string
  readonly to: 'godot' | 'cocos' | 'json'
  readonly out: string
  readonly ppu: number
  readonly skin: string | null
  /** null = 从目录所在的 Unity 工程认 */
  readonly colorSpace: ColorSpace | null
  /** 只对 --to cocos 有用:排序边界(见 cocosExport.ts) */
  readonly isolate: 'auto' | 'on' | 'off'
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
    const value = argv[++i]
    if (value === undefined) return `${arg} 缺少取值`
    flags.set(arg.slice(2), value)
  }
  const input = positional[0]
  if (input === undefined) return '缺少输入目录'
  if (!existsSync(input) || !statSync(input).isDirectory()) return `不是目录:${input}`
  const to = flags.get('to')
  if (to !== 'godot' && to !== 'cocos' && to !== 'json') return '--to 要是 godot、cocos 或 json'
  const ppu = Number(flags.get('ppu') ?? '100')
  if (!Number.isFinite(ppu) || ppu <= 0) return `--ppu 要是正数`
  const colorSpace = flags.get('color-space') ?? null
  if (colorSpace !== null && colorSpace !== 'linear' && colorSpace !== 'gamma') return '--color-space 要是 linear 或 gamma'
  const isolate = flags.get('isolate') ?? 'auto'
  if (isolate !== 'auto' && isolate !== 'on' && isolate !== 'off') return `--isolate 只能是 auto / on / off,给的是 ${isolate}`
  if (flags.has('isolate') && to !== 'cocos') return '--isolate 只对 --to cocos 有用'
  const resolved = resolve(input)
  return {
    input: resolved, to, out: resolve(flags.get('out') ?? `${resolved}_${to}`), ppu, skin: flags.get('skin') ?? null,
    colorSpace: colorSpace as ColorSpace | null,
    isolate,
  }
}

const MARKS: Record<string, string> = { loss: '✗', approximated: '≈', info: 'ℹ' }
const describe = (issue: ConversionIssue) => `  ${MARKS[issue.level] ?? '·'} ${issue.path}:${issue.message}`
const TARGETS = { godot: 'Godot 4', cocos: 'Cocos Creator 3.8', json: 'Spine 4.1 JSON' } as const
const USAGE = '用法:pnpm from-unity <Unity 产物目录> --to godot|cocos|json [--out 目录] [--ppu 100] [--skin 初始皮肤] [--color-space linear|gamma] [--isolate auto|on|off]'

function main(): void {
  const parsed = parseArgs(process.argv.slice(2))
  if (typeof parsed === 'string') {
    console.error(`✗ ${parsed}\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  const files = readUnityDir(parsed.input)
  const colorSpace = parsed.colorSpace ?? detectColorSpace(parsed.input)?.space ?? null
  const imported = importUnity(files, { pixelsPerUnit: parsed.ppu, ...(colorSpace === null ? {} : { colorSpace }) })
  const name = imported.name
  // 自检:写出的 Spine JSON 要能被自己的读取器读通
  const part = fromJson(imported.json)
  console.log(`Unity → ${TARGETS[parsed.to]}:${basename(parsed.input)}`)
  console.log(`  骨骼 ${part.bones.length},slot ${part.slots.length},皮肤 ${part.skins.length},动画 ${part.animations.length},色彩空间 ${colorSpace ?? '不知道(按 linear)'}`)
  for (const issue of imported.issues) console.log(describe(issue))

  const dir = join(parsed.out, name)
  mkdirSync(dir, { recursive: true })
  const skin = parsed.skin ?? imported.initialSkin
  if (parsed.to === 'json') {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(imported.json, null, 2))
    writeFileSync(join(dir, `${name}.atlas`), writeAtlas(imported.atlas))
    // 贴图从读取器拿:PSD Importer 的角色,大图是读取器按 .meta 重新拼的,目录里没有
    for (const page of imported.atlas.pages) {
      const image = imported.sources.get(page.name)
      if (image !== undefined) writeFileSync(join(dir, page.name), encodePng(image))
    }
  } else if (parsed.to === 'cocos') {
    const result = exportToCocos(part, imported.atlas, imported.sources, { name, isolate: parsed.isolate, ...(skin === null ? {} : { skin }) })
    writeCocosSkeleton(dir, name, result)
    if (result.runtime) console.log(`  ℹ 运行时脚本已拷到 ${relative(parsed.out, installCocosRuntime(parsed.out))}/(AnimatorGoMesh / AnimatorGoClip / AnimatorGoSortingBoundary),整个输出目录一起拷进工程 assets/`)
    for (const issue of result.issues) console.log(describe(issue))
  } else {
    const result = exportToGodot(part, imported.atlas, imported.sources, {
      name,
      resDir: godotResDir(findGodotProject(dir), dir),
      ...(skin === null ? {} : { skin }),
    })
    for (const out of result.files) writeFileSync(join(dir, out.path), typeof out.content === 'string' ? out.content : Buffer.from(out.content))
    for (const issue of result.issues) console.log(describe(issue))
  }
  console.log(`→ ${dir}`)
}

main()
