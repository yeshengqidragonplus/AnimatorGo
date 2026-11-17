/**
 * 降级用:把 4.x「每个分量各一条曲线」的时间轴,拟合成 3.8「所有分量共用一条曲线」的关键帧。
 *
 * ```
 * 4.x   分量 c 在一段里的取值 = 它自己的三次贝塞尔(控制点是绝对的时间 / 取值)
 * 3.8   分量 c 在一段里的取值 = 起点 + (终点 − 起点) × Y(p)        ← Y 是这一帧唯一的一条归一化曲线,所有分量共用
 * ```
 *
 * 所以 3.8 表达得了的只有一种情况:各分量归一化之后是同一条曲线。表达不了的有三种,真实骨架里都不少:
 *
 * 1. **各分量的曲线形状不同** —— x 先快后慢、y 先慢后快
 * 2. **某个分量首尾取值相同、中间有起伏** ——「终点 − 起点」是 0,乘什么都是 0,3.8 里这个分量不动
 * 3. **X、Y 是两条单轴时间轴**(4.x 才有),键的时刻、曲线、阶梯各管各的 —— 3.8 只有双轴的;各转成一条双轴的话,
 *    后一条把前一条整个盖掉(实测)
 *
 * 三种是同一个问题:每个分量有一条自己的轨迹,要找一串关键帧 + 每段一条共用曲线去贴它。做法:
 *
 * - 关键帧的时刻先取各分量的并集,每个分量在每一段里都是一条三次曲线(线性、不动的也算)
 * - 一段里取「变化最大」的分量的曲线形状当共用曲线 —— 这个分量是精确的;别的分量按它的形状走,逐点量和自己原来的曲线差多少
 * - 差得超过容差就把这一段从中间劈开(每个分量各自按时间劈,劈出来的还是它那条曲线的一截),两半各自再来;
 *   段越短各分量的形状越接近,总会贴上
 * - 一个分量在段尾跳变(阶梯)、别的分量在动:动的拟合到跳变前 0.1 毫秒,补一个阶梯键撑到段尾
 *
 * 各分量形状相同的时间轴(绝大多数)一个键都不加,出来的和原来一样。
 *
 * ⚠️ **在时间上折返的贝塞尔劈不了**(`isFolded`:时间控制点出了这一段、出到时间不再单调)。真实数据里有:
 * 「某一时刻的取值」数学上不唯一,运行时是按折线取第一个交点。这种段不劈、不量误差,
 * 照原样整段转(共用曲线取代表分量的,两个版本的运行时对它的算法一样);别的分量形状不同就算贴不上,由调用方报 loss。
 */

export type Cubic = readonly [number, number, number, number]

/** 一个分量的轨迹(4.x 的写法)。`curves[i]` 管第 i 个键到下一个键:线性 / 阶梯 / 绝对控制点 `[cx1, cy1, cx2, cy2]` */
export interface Track {
  readonly times: readonly number[]
  readonly values: readonly number[]
  readonly curves: readonly ('linear' | 'stepped' | readonly number[])[]
}

/** 拟合出来的一个 3.8 关键帧:各分量的取值,到下一帧怎么走(最后一帧没有) */
export interface SharedKey {
  readonly time: number
  readonly values: readonly number[]
  readonly curve?: 'linear' | 'stepped' | 'bezier'
  /** 3.8 的归一化控制点 `[cx1, cy1, cx2, cy2]`,`curve` 是 bezier 时才有 */
  readonly bezier?: readonly number[]
}

export interface SharedFit {
  readonly keys: SharedKey[]
  /** 为了贴上原来的轨迹多加的键(不算各分量本来就有的) */
  readonly inserted: number
  /** 贴得最差的地方差多少,以容差为单位(≤ 1 = 在容差里)。不算 `folded` 的那些段 */
  readonly worst: number
  /** 劈到头还超容差的段数 */
  readonly failed: number
  /** 时间上折返、劈不了,而各分量的曲线又不一样的段数 —— 这些段只有代表分量是对的 */
  readonly folded: number
}

/**
 * 这条贝塞尔在时间上是不是折返的(时间随参数不单调):折返的曲线「某一时刻的取值」不唯一,不能劈、不能按时刻求值。
 *
 * 时间控制点都在段 [from, to] 里时一定单调;出了段不一定折返(略微出界的往往还是单调的,真实数据里有 ——
 * hammer 的一条 0° → −460° 的旋转,控制点出界 2%,照样要劈开),所以按导数判:时间对参数的导数是
 * `a(1−s)² + 2b(1−s)s + c·s²`(a、b、c 是相邻控制点的间距),它在 [0, 1] 上不变号才单调。
 */
export function isFolded(from: number, to: number, cx1: number, cx2: number): boolean {
  const a = cx1 - from
  const b = cx2 - cx1
  const c = to - cx2
  const slack = (to - from) * 1e-6
  if (a < -slack || c < -slack) return true
  return b < 0 && b * b > Math.max(a, 0) * Math.max(c, 0) + slack * slack
}

/**
 * 一段最多对半劈这么多层。只在贴不上的地方往下劈,所以平时用不到这么深 —— 深的是两个分量先后「猛地一下」的那种曲线
 * (接近阶梯的贝塞尔),要劈到几毫秒一截才贴得上
 */
const MAX_DEPTH = 10
/** 每一截量误差的采样点数 */
const SAMPLES = 15
/** 跳变之前留这么多秒(同一时刻不能有两个键)。这一小会儿里在动的分量是停住的,所以要短:每秒走 500 像素的也只差 0.05 像素 */
const PRE_JUMP = 1e-4

export const mix = (p: number, q: number, s: number): number => p + (q - p) * s

const cubicAt = (p: Cubic, s: number): number => {
  const u = 1 - s
  return u * u * u * p[0] + 3 * u * u * s * p[1] + 3 * u * s * s * p[2] + s * s * s * p[3]
}

/** 三次贝塞尔(四个控制值)在参数 [from, to] 上那一截的四个控制值 —— 同一条曲线,只是重新参数化,不是近似 */
export function subCubic(p: Cubic, from: number, to: number): [number, number, number, number] {
  // 极形式(blossom):三层 de Casteljau 各用一个参数
  const blossom = (u: number, v: number, w: number): number => {
    const q0 = mix(p[0], p[1], u)
    const q1 = mix(p[1], p[2], u)
    const q2 = mix(p[2], p[3], u)
    return mix(mix(q0, q1, v), mix(q1, q2, v), w)
  }
  return [blossom(from, from, from), blossom(from, from, to), blossom(from, to, to), blossom(to, to, to)]
}

/** 时间是单调的:二分解 times(s) = target */
function paramAt(times: Cubic, target: number): number {
  if (target <= times[0]) return 0
  if (target >= times[3]) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2
    if (cubicAt(times, mid) < target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

const straight = (from: number, to: number): [number, number, number, number] => [from, mix(from, to, 1 / 3), mix(from, to, 2 / 3), to]

/** 一个分量在一段时间里的轨迹:(时间, 取值) 平面上的一条三次曲线 */
interface Piece {
  readonly t: Cubic
  readonly v: Cubic
  /** 取值在变(不是一条水平线) */
  readonly moving: boolean
  /** 取值随时间线性地变(来自线性段) */
  readonly line: boolean
  /** 这一段里它是「停着」的:阶梯段,或者在它的第一个键之前 / 最后一个键之后 */
  readonly held: boolean
  /** 段尾跳变(阶梯段的下一个键到了,取值不同) */
  readonly jump: boolean
  /** 来自一条时间上折返的贝塞尔(见 isFolded):不能劈、不能按时刻求值 */
  readonly folded: boolean
}

const isMoving = (v: Cubic): boolean => Math.max(Math.abs(v[1] - v[0]), Math.abs(v[2] - v[0]), Math.abs(v[3] - v[0])) > 1e-9

/** 轨迹在 [from, to] 这一段里的样子。这一段不跨它的关键帧(调用方拿所有分量的关键帧时刻的并集来切) */
function pieceOf(track: Track, from: number, to: number, neutral: number): Piece {
  const resting = (value: number, jump: boolean): Piece => ({ t: straight(from, to), v: [value, value, value, value], moving: false, line: false, held: true, jump, folded: false })
  const count = track.times.length
  // 第一个键之前是 setup 的值(偏移的中性值),最后一个键之后停在最后一个键上
  if (count === 0) return resting(neutral, false)
  if (to <= track.times[0]!) return resting(neutral, to === track.times[0] && track.values[0] !== neutral)
  if (from >= track.times[count - 1]!) return resting(track.values[count - 1]!, false)

  let i = 0
  while (i + 2 < count && track.times[i + 1]! <= from) i++
  const t0 = track.times[i]!
  const t1 = track.times[i + 1]!
  const v0 = track.values[i]!
  const v1 = track.values[i + 1]!
  const curve = track.curves[i] ?? 'linear'
  if (curve === 'stepped') return resting(v0, to === t1 && v1 !== v0)

  const line = curve === 'linear'
  const times: Cubic = line ? straight(t0, t1) : [t0, curve[0]!, curve[2]!, t1]
  const values: Cubic = line ? straight(v0, v1) : [v0, curve[1]!, curve[3]!, v1]
  const start = from === t0 ? 0 : paramAt(times, from)
  const end = to === t1 ? 1 : paramAt(times, to)
  const t = subCubic(times, start, end)
  const v = subCubic(values, start, end)
  // 两头用原来的数,不让重新参数化的舍入漏进关键帧
  t[0] = from
  t[3] = to
  if (start === 0) v[0] = v0
  if (end === 1) v[3] = v1
  return { t, v, moving: isMoving(v), line, held: false, jump: false, folded: !line && isFolded(t0, t1, curve[0]!, curve[2]!) }
}

/** 一截在时刻 at 劈成两截 */
function splitPiece(piece: Piece, at: number): [Piece, Piece] {
  if (!piece.moving) {
    return [
      { ...piece, t: straight(piece.t[0], at), jump: false },
      { ...piece, t: straight(at, piece.t[3]) },
    ]
  }
  const s = paramAt(piece.t, at)
  const leftT = subCubic(piece.t, 0, s)
  const rightT = subCubic(piece.t, s, 1)
  const leftV = subCubic(piece.v, 0, s)
  const rightV = subCubic(piece.v, s, 1)
  leftT[0] = piece.t[0]
  leftT[3] = at
  rightT[0] = at
  rightT[3] = piece.t[3]
  leftV[0] = piece.v[0]
  rightV[0] = leftV[3]
  rightV[3] = piece.v[3]
  return [
    { ...piece, t: leftT, v: leftV, moving: isMoving(leftV), jump: false },
    { ...piece, t: rightT, v: rightV, moving: isMoving(rightV) },
  ]
}

/** 轨迹在某个时刻的取值(时刻落在关键帧上取那个键的值:阶梯跳变之后的) */
function valueAt(track: Track, time: number, neutral: number): number {
  const count = track.times.length
  if (count === 0 || time < track.times[0]!) return neutral
  let i = 0
  while (i + 1 < count && track.times[i + 1]! <= time) i++
  if (i === count - 1 || track.times[i] === time) return track.values[i]!
  const piece = pieceOf(track, track.times[i]!, track.times[i + 1]!, neutral)
  return piece.moving ? cubicAt(piece.v, paramAt(piece.t, time)) : piece.v[0]
}

/**
 * 一段里各分量共用哪条曲线,以及照它走各分量离自己原来的轨迹最多差多少(以容差为单位)。
 * `bezier` 为 null = 写成线性。
 */
function sharedOf(pieces: readonly Piece[], tolerance: readonly number[]): { bezier: number[] | null; error: number } {
  const from = pieces[0]!.t[0]
  const span = pieces[0]!.t[3] - from

  // 代表分量:首尾取值变化最大的(按各自的容差折算)。它的形状就是共用曲线,它自己是精确的
  let dominant = -1
  let best = 0
  pieces.forEach((p, c) => {
    const weight = Math.abs(p.v[3] - p.v[0]) / tolerance[c]!
    if (p.moving && weight > best) {
      best = weight
      dominant = c
    }
  })
  // 没有哪个分量首尾取值不同:3.8 里这一段谁都不动。中间鼓出去的那些,鼓出去多少就差多少
  if (dominant < 0) {
    let error = 0
    pieces.forEach((p, c) => {
      if (!p.moving) return
      for (let j = 1; j <= SAMPLES; j++) error = Math.max(error, Math.abs(cubicAt(p.v, j / (SAMPLES + 1)) - p.v[0]) / tolerance[c]!)
    })
    return { bezier: null, error }
  }
  // 在动的都是线性的:写成线性,精确
  if (pieces.every((p) => !p.moving || p.line)) return { bezier: null, error: 0 }

  const normalized = (p: Piece): number[] => {
    const rise = p.v[3] - p.v[0]
    // 存进文件是 float32
    return [(p.t[1] - from) / span, (p.v[1] - p.v[0]) / rise, (p.t[2] - from) / span, (p.v[2] - p.v[0]) / rise].map(Math.fround)
  }
  const d = pieces[dominant]!
  const bezier = normalized(d)
  // 时间上折返的曲线没法按时刻求值:只看别的分量归一化之后是不是同一条(是就精确,不是就贴不上)
  if (pieces.some((p) => p.folded)) {
    const same = pieces.every((p, c) => {
      if (c === dominant || !p.moving) return true
      if (Math.abs(p.v[3] - p.v[0]) <= 1e-9) return false
      return normalized(p).every((v, at) => Math.abs(v - bezier[at]!) <= 1e-6)
    })
    return { bezier, error: same ? 0 : Infinity }
  }
  const sharedT: Cubic = [0, bezier[0]!, bezier[2]!, 1]
  const sharedV: Cubic = [0, bezier[1]!, bezier[3]!, 1]
  let error = 0
  pieces.forEach((p, c) => {
    if (c === dominant || !p.moving) return
    for (let j = 1; j <= SAMPLES; j++) {
      const fraction = j / (SAMPLES + 1)
      const truth = cubicAt(p.v, paramAt(p.t, from + span * fraction))
      const approximated = p.v[0] + (p.v[3] - p.v[0]) * cubicAt(sharedV, paramAt(sharedT, fraction))
      error = Math.max(error, Math.abs(truth - approximated) / tolerance[c]!)
    }
  })
  return { bezier, error }
}

/**
 * 把各分量的轨迹拟合成 3.8 的关键帧。
 *
 * @param neutral 时间轴第一个键之前的取值(偏移的中性值:位移 / 斜切 0,缩放 1)
 * @param tolerance 每个分量允许差多少(取值的单位)
 */
export function fitSharedCurves(tracks: readonly Track[], neutral: number, tolerance: readonly number[]): SharedFit {
  const times = [...new Set(tracks.flatMap((t) => t.times))].sort((p, q) => p - q)
  const keys: SharedKey[] = []
  let inserted = 0
  let worst = 0
  let failed = 0
  let folded = 0
  if (times.length === 0) return { keys, inserted, worst, failed, folded }

  const fit = (pieces: readonly Piece[], depth: number): void => {
    const from = pieces[0]!.t[0]
    const to = pieces[0]!.t[3]
    const shared = sharedOf(pieces, tolerance)
    const middle = (from + to) / 2
    // 文件里的时刻是 float32:劈出来的键不能和两头落到同一个时刻上
    const splittable = depth < MAX_DEPTH && Math.fround(middle) > Math.fround(from) && Math.fround(to) > Math.fround(middle)
    const unsplittable = pieces.some((p) => p.folded)
    if (shared.error <= 1 || !splittable || unsplittable) {
      keys.push({ time: from, values: pieces.map((p) => p.v[0]), ...(shared.bezier === null ? { curve: 'linear' as const } : { curve: 'bezier' as const, bezier: shared.bezier }) })
      if (unsplittable) {
        if (shared.error > 1) folded++
      } else {
        worst = Math.max(worst, shared.error)
        if (shared.error > 1) failed++
      }
      return
    }
    const halves = pieces.map((p) => splitPiece(p, middle))
    inserted++
    fit(halves.map((h) => h[0]), depth + 1)
    fit(halves.map((h) => h[1]), depth + 1)
  }

  for (let k = 0; k + 1 < times.length; k++) {
    const from = times[k]!
    const to = times[k + 1]!
    const pieces = tracks.map((t) => pieceOf(t, from, to, neutral))
    const jumps = pieces.some((p) => p.jump)
    if (!pieces.some((p) => p.moving)) {
      // 谁都不动:阶梯段(或者都停着)照样写成阶梯,别的写成线性 —— 两种写法取值一样
      keys.push({ time: from, values: pieces.map((p) => p.v[0]), curve: jumps || pieces.every((p) => p.held) ? 'stepped' : 'linear' })
      continue
    }
    if (!jumps) {
      fit(pieces, 0)
      continue
    }
    // 有的分量在段尾跳变、有的在动(只会出现在合并的单轴时间轴里):动的拟合到跳变前一点,再用一个阶梯键撑到段尾
    const before = to - Math.min(PRE_JUMP, (to - from) / 2)
    const trimmed = pieces.map((p) => splitPiece(p, before)[0])
    fit(trimmed, 0)
    keys.push({ time: before, values: trimmed.map((p) => p.v[3]), curve: 'stepped' })
    inserted++
  }
  const last = times[times.length - 1]!
  keys.push({ time: last, values: tracks.map((t) => valueAt(t, last, neutral)) })
  return { keys, inserted, worst, failed, folded }
}
