import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cocosUuid, RUNTIME_DIR_UUID, RUNTIME_SCRIPTS } from '../cocos/ids.ts'
import { directoryMeta } from '../cocos/meta.ts'
import type { CocosExportResult } from '../spine-convert/cocos/export.ts'

/**
 * Cocos 产物落盘:`pnpm cocos`(Spine → Cocos)和 `pnpm from-unity --to cocos`(Unity → Cocos)共用。
 */

export function writeIfChanged(target: string, content: string | Uint8Array): void {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  // 内容没变就不碰 —— Cocos 编辑器开着时每次重写都会触发重新导入
  if (existsSync(target) && readFileSync(target).equals(bytes)) return
  writeFileSync(target, bytes)
}

/** 一个骨架的产物写到 `dir`(连同目录自己的 `.meta`;uuid 由名字定,重导不变) */
export function writeCocosSkeleton(dir: string, name: string, result: CocosExportResult): void {
  mkdirSync(join(dir, 'images'), { recursive: true })
  writeIfChanged(`${dir}.meta`, directoryMeta(cocosUuid(`${name}/dir`)))
  for (const out of result.files) writeIfChanged(join(dir, out.path), out.content)
}

/**
 * 运行时脚本随产物拷进工程一次(输出目录下 AnimatorGoRuntime/,不放每个骨架目录 —— 同一个类出现两次编译不过)。
 * `.meta` 带固定 uuid(ids.ts 的 RUNTIME_SCRIPTS),prefab 里的组件靠它认类。内容没变就不碰
 */
export function installCocosRuntime(outDir: string): string {
  const src = fileURLToPath(new URL('../../tools/cocos/runtime/', import.meta.url))
  const dir = join(outDir, 'AnimatorGoRuntime')
  mkdirSync(dir, { recursive: true })
  writeIfChanged(`${dir}.meta`, directoryMeta(RUNTIME_DIR_UUID))
  for (const name of Object.keys(RUNTIME_SCRIPTS)) {
    for (const file of [`${name}.ts`, `${name}.ts.meta`]) writeIfChanged(join(dir, file), readFileSync(join(src, file)))
  }
  return dir
}
