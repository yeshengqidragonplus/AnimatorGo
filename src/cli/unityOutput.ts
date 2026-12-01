import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RenderPipeline } from '../unity/writePrefab.ts'

/**
 * 往 Unity 工程里落盘时几个命令共用的东西:`pnpm unity`(正常动画)、`pnpm vat`、`pnpm from-unity --to vat`。
 */

/** 输出目录所在的 Unity 工程根(有 Packages/manifest.json 的那层);不在工程里返回 null */
export function findUnityProject(outDir: string): string | null {
  let dir = resolve(outDir)
  for (let up = 0; up < 12; up++) {
    if (existsSync(join(dir, 'Packages', 'manifest.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * 共用的运行时文件(带脚本模式的 AnimatorGoSkins.cs、混合模式和被遮罩遮住的 SkinnedMeshRenderer 用的着色器),随产物拷进工程
 * **一次**(放在输出目录下 AnimatorGoRuntime/,不放每个骨架目录 —— 同一个类出现两次就编译不过,同一个 GUID 出现两次
 * Unity 会改掉一个)。`.meta` 带固定 GUID,prefab / 材质靠它认。内容没变就不碰
 */
export function installRuntime(outDir: string, names: readonly string[]): string {
  const src = fileURLToPath(new URL('../../tools/unity/runtime/', import.meta.url))
  const dir = join(outDir, 'AnimatorGoRuntime')
  mkdirSync(dir, { recursive: true })
  for (const file of names.flatMap((n) => [n, `${n}.meta`])) {
    const target = join(dir, file)
    if (existsSync(target) && readFileSync(target).equals(readFileSync(join(src, file)))) continue
    copyFileSync(join(src, file), target)
  }
  return dir
}

/**
 * 从输出目录往上找 Unity 工程,看它用的是哪套渲染管线。
 *
 * ⚠️ **两套管线的默认 sprite 材质不是同一个**,给错了整个角色是粉红的。
 * 输出目录通常就在 `Assets/` 下面,所以往上走能找到 `Packages/manifest.json`。
 * 找不到就按内置管线 —— 那是 Unity 的默认。
 */
export function detectRenderPipeline(outDir: string): { pipeline: RenderPipeline; from: string | null } {
  let dir = resolve(outDir)
  for (let up = 0; up < 12; up++) {
    const manifest = join(dir, 'Packages', 'manifest.json')
    if (existsSync(manifest)) {
      const text = readFileSync(manifest, 'utf8')
      const urp = text.includes('com.unity.render-pipelines.universal')
      return { pipeline: urp ? 'urp' : 'builtin', from: manifest }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { pipeline: 'builtin', from: null }
}

/** 内容没变就不碰 —— Unity 开着时每次重写都会触发重新导入 */
export function writeIfChanged(target: string, content: string | Uint8Array): void {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  if (existsSync(target) && readFileSync(target).equals(bytes)) return
  writeFileSync(target, bytes)
}

/** VAT 的产物写到 `<outDir>/<名字>_vat/`,着色器和脚本拷到 `<outDir>/AnimatorGoRuntime/`。返回产物目录 */
export function writeVatOutput(outDir: string, name: string, result: { readonly files: readonly { path: string; content: string | Uint8Array }[]; readonly runtimeFiles: readonly string[] }): string {
  const dir = join(outDir, `${name}_vat`)
  mkdirSync(dir, { recursive: true })
  for (const file of result.files) writeIfChanged(join(dir, file.path), file.content)
  installRuntime(outDir, result.runtimeFiles)
  return dir
}
