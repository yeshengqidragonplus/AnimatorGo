import { triangulatePolygon, type Point } from '../clipping.ts'

/**
 * VAT 里的 clipping 遮罩:几何的那一半。
 *
 * VAT 是一张网格一次绘制,没有地方插一次「写模板缓冲」。所以遮罩不走模板,改成**在着色器里按半平面裁**:
 * 多边形拆成几个凸块,每个凸块的顶点和别的顶点一样逐帧烘进数据贴图;被遮的部件对每个凸块各排一份几何,顶点着色器算出
 * 「这个顶点到凸块每条边的有向距离」交给光栅化去插值(对位置是线性的,插值出来就是那个像素到边的距离),片元里
 * 哪条边的距离是负的就丢掉。凸块之间不重叠,几份几何合起来正好是「部件 ∩ 多边形」。
 *
 * 这里只管两件和引擎无关的事:多边形怎么拆成凸块、每一刻每个 slot 被哪个遮罩裁。
 */

/** 一个凸块最多几个顶点 —— 着色器里用 4 个 float4 传到边的距离,一条边一个分量 */
export const CLIP_PIECE_MAX_VERTICES = 16

const signedArea = (points: readonly Point[], indices: readonly number[]): number => {
  let area = 0
  for (let i = 0; i < indices.length; i++) {
    const p = points[indices[i]!]!, q = points[indices[(i + 1) % indices.length]!]!
    area += p.x * q.y - q.x * p.y
  }
  return area / 2
}

/** 判凸 / 判面积用的容差:跟着多边形的大小走(包围盒对角线的平方) */
function toleranceOf(points: readonly Point[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const d2 = (maxX - minX) ** 2 + (maxY - minY) ** 2
  return Number.isFinite(d2) ? d2 * 1e-9 : 0
}

/** indices 围成的多边形是不是逆时针的凸多边形(共线的点算凸) */
function isConvexCcw(points: readonly Point[], indices: readonly number[], tolerance: number): boolean {
  const n = indices.length
  if (n < 3) return false
  for (let i = 0; i < n; i++) {
    const a = points[indices[i]!]!, b = points[indices[(i + 1) % n]!]!, c = points[indices[(i + 2) % n]!]!
    if ((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) < -tolerance) return false
  }
  return signedArea(points, indices) > tolerance
}

/** 两个凸块有一条公共边(a 里 u→v、b 里 v→u)的话,沿这条边拼成一个多边形 */
function join(a: readonly number[], b: readonly number[]): number[] | null {
  for (let i = 0; i < a.length; i++) {
    const u = a[i]!, v = a[(i + 1) % a.length]!
    const j = b.indexOf(v)
    if (j < 0 || b[(j + 1) % b.length] !== u) continue
    const out = a.slice(0, i + 1)
    for (let k = 2; k < b.length; k++) out.push(b[(j + k) % b.length]!)
    out.push(...a.slice(i + 1))
    return out
  }
  return null
}

/**
 * 简单多边形 → 凸块。每个凸块是原多边形顶点的下标,**按逆时针排**(原多边形是顺时针的也一样),不超过 maxVertices 个。
 *
 * 做法:耳切法三角化,再把相邻的三角形 / 凸块沿公共对角线往回拼 —— 拼完还是凸的、顶点数没超就拼。凸多边形(不超过
 * maxVertices 个点)拼回来就是它自己,一块。面积是 0 的多边形(缩放到 0 了)返回空:什么都不留。
 */
export function convexPieces(points: readonly Point[], maxVertices: number = CLIP_PIECE_MAX_VERTICES): number[][] {
  const n = points.length
  if (n < 3) return []
  const all = points.map((_, i) => i)
  const tolerance = toleranceOf(points)
  const area = signedArea(points, all)
  if (Math.abs(area) <= tolerance) return []
  // 统一成逆时针再拆
  const order = area > 0 ? all : [...all].reverse()
  const ccw = order.map((i) => points[i]!)
  const triangles = triangulatePolygon(ccw)
  let pieces: number[][] = []
  for (let k = 0; k + 2 < triangles.length; k += 3) {
    const t = [triangles[k]!, triangles[k + 1]!, triangles[k + 2]!]
    if (signedArea(ccw, t) > tolerance) pieces.push(t)
  }
  let merged = true
  while (merged) {
    merged = false
    search: for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        const m = join(pieces[i]!, pieces[j]!)
        if (m === null || m.length > maxVertices || !isConvexCcw(ccw, m, tolerance)) continue
        pieces[i] = m
        pieces = pieces.filter((_, k) => k !== j)
        merged = true
        break search
      }
    }
  }
  return pieces.map((p) => p.map((i) => order[i]!))
}

/** 上一帧的拆法这一帧还能不能用:每一块还是逆时针的凸多边形(多边形动了、翻面了就可能不是) */
export function piecesStillValid(points: readonly Point[], pieces: readonly (readonly number[])[]): boolean {
  if (pieces.length === 0) return false
  const tolerance = toleranceOf(points)
  return pieces.every((p) => isConvexCcw(points, p, tolerance))
}

/**
 * 这一刻每个 slot 被哪个遮罩裁:返回遮罩所在 slot 的下标,不裁是 -1。按 Spine 画 slot 的循环:
 * 画到挂着 clipping attachment 的 slot 开始裁,之后的 slot 都按它裁,画完它的 endSlot 结束(endSlot 不在它后面就裁到最后);
 * 已经在裁的时候又碰到一个 clipping attachment,后来的那个不生效。
 *
 * @param order 绘制顺序(先画的在前)
 * @param endSlotOf 这个 slot 这一刻挂的是不是 clipping attachment:是就返回它的 endSlot,不是返回 null
 */
export function clippedBy(order: readonly number[], slotCount: number, endSlotOf: (slot: number) => number | null): Int32Array {
  const out = new Int32Array(slotCount).fill(-1)
  let active = -1
  let end = -1
  for (const slot of order) {
    const e = endSlotOf(slot)
    if (e !== null && active < 0) { active = slot; end = e; continue }
    if (e === null) out[slot] = active
    if (active >= 0 && slot === end) active = -1
  }
  return out
}

/** 点在不在凸块里(逆时针;边上算在里面)—— 测试和 TypeScript 版的着色器共用 */
export function insideConvex(piece: readonly Point[], x: number, y: number): boolean {
  for (let i = 0; i < piece.length; i++) {
    const a = piece[i]!, b = piece[(i + 1) % piece.length]!
    if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false
  }
  return piece.length >= 3
}
