import type { EngineKind } from '../types.ts'
import { bandpass, clamp, halve, median, powerSpectrum, quantile } from './math.ts'
import { HOP, type Track } from './track.ts'

/**
 * 爆発の並び方から気筒を推し量る。手がかりは 2 つ。
 *
 * 1. 低く安定した回転での、包絡の指紋（fingerprint）
 * 追った周期で時間軸を伸び縮みさせ、回転が揺れても 1 周期がいつも同じ長さになるようにしてから、
 * 包絡の自己相関をとる。270°クランクなら 0.375 と 0.625 サイクルのずれで、4 気筒なら 1/4 刻みで山が立つので、
 * これを点火間隔の指紋として、配列ごとの理論形と比べる。
 * 2. 回転を上げた所での、次数の並び（orders）
 * 4 気筒なら 4・8・12 次が、3 気筒なら 3・6・9 次が、180°クランクなら 2・6・10 次以外が強い。
 *
 * 等間隔の爆発は、4 気筒 1,300 rpm でも単気筒 5,200 rpm でも同じ音になる。そこは回転数としてあり得るかで決める。
 */

/** 点火の並び（1 サイクル = 1） */
export interface Layout {
  kind: EngineKind
  at: number[]
  /** 回り切ってしまう回転数の目安。これを大きく超える読みは採らない */
  limit: number
}
const LAYOUTS: Layout[] = [
  { kind: 'single', at: [0], limit: 10000 },
  { kind: 'twin', at: [0, 1 / 2], limit: 12500 },
  { kind: 'twin', at: [0, 1 / 4], limit: 12500 },
  // 270°クランクと 90°V は同じ間隔になる。315° は 45°V
  { kind: 'vtwin', at: [0, 3 / 8], limit: 11500 },
  { kind: 'vtwin', at: [0, 7 / 16], limit: 8000 },
  { kind: 'triple', at: [0, 1 / 3, 2 / 3], limit: 13500 },
  { kind: 'four', at: [0, 1 / 4, 1 / 2, 3 / 4], limit: 16500 },
  // T プレーンの 3 気筒は 180-270-270、クロスプレーンと 180°クランクの 90°V4 は 270-180-90-180
  { kind: 'triple', at: [0, 1 / 4, 5 / 8], limit: 13500 },
  { kind: 'four', at: [0, 3 / 8, 5 / 8, 3 / 4], limit: 16500 },
]
/** 追った周期 1 回分が、何サイクルにあたるか */
const RATIOS = [1 / 4, 1 / 3, 1 / 2, 1, 2]

export interface Reading {
  layout: Layout
  /** 1 秒あたりのサイクル数 = 追った周波数 × ratio */
  ratio: number
  /** 対数の確からしさ */
  score: number
}

/** 位相 1 周期あたりの標本数 */
const GRID = 48
const SPAN = 4.25

/** frames の区間の包絡を、位相の等間隔に並べ直す。帯域ごとに 1 本。音量のゆっくりした変化は除く */
function unwrap(track: Track, rate: number, from: number, to: number): Float64Array[] {
  const hz = quantile(track.hz.slice(from, to).filter(v => v > 0), 0.5)
  // 1 周期が 32〜64 標本になる段を使う。爆発の盛り上がりが残り、搬送波の波は消える
  const level = clamp(Math.round(Math.log2(rate / hz / 48)), 0, 6)
  const r = rate / 2 ** level
  const times: number[] = []
  let phase = 0
  for (let f = from; f < to; f++) {
    const h = track.hz[f]! || hz
    const next = phase + h * track.hop
    for (let k = Math.ceil(phase * GRID); k < next * GRID; k++) times[k] = f * track.hop + (k / GRID - phase) / h
    phase = next
  }
  return track.channels.slice(0, 4).map(ch => {
    const x = ch.levels[level]!
    const root = Float64Array.from(x, v => Math.sqrt(Math.max(0, v)))
    const e = new Float64Array(times.length)
    for (let k = 0; k < e.length; k++) {
      const p = Math.min(times[k]! * r, root.length - 1.001)
      const i = Math.floor(p)
      e[k] = root[i]! + (root[i + 1]! - root[i]!) * (p - i)
    }
    const flat = new Float64Array(e.length)
    let sum = 0
    let count = 0
    for (let i = 0; i < e.length + GRID; i++) {
      if (i < e.length) {
        sum += e[i]!
        count++
      }
      if (i > 2 * GRID) {
        sum -= e[i - 2 * GRID - 1]!
        count--
      }
      if (i >= GRID) flat[i - GRID] = e[i - GRID]! - sum / count
    }
    return flat
  })
}

function correlate(x: Float64Array, lag: number): number {
  let ab = 0
  let aa = 0
  let bb = 0
  for (let i = 0; i + lag < x.length; i++) {
    ab += x[i]! * x[i + lag]!
    aa += x[i]! ** 2
    bb += x[i + lag]! ** 2
  }
  return ab / (Math.sqrt(aa * bb) + 1e-12)
}

export interface Print {
  /** i 番目は、i / GRID 周期ずらしたときの包絡の相関 */
  shape: Float64Array
  /** 気筒ごとの個性が m 周期ごとに戻ってくる証拠の強さ（m = 2, 3, 4。0 なら無し） */
  repeat: Record<number, number>
  /** 遠くの山の位置から分かる、追った周波数の偏り（真値 / 追った値） */
  trim: number
  /** 回転を上げた所が無ければ null */
  orders: Orders | null
}

export function fingerprint(track: Track, rate: number, from: number, to: number): Omit<Print, 'orders'> {
  const bands = unwrap(track, rate, from, to)
  const shape = new Float64Array(Math.round(SPAN * GRID) + 1)
  let total = 0
  const hz = median(track.hz.subarray(from, to).filter(v => v > 0))
  // 2 kHz 以上は動弁の打音が混じるので、爆発の並びを見るのには使わない
  bands.slice(0, 3).forEach((x, b) => {
    const corr = shape.map((_, lag) => correlate(x, lag))
    // 周期が短いと、低い帯域では音の波そのものが細かい爆発の並びに見える。追うときと同じ重みで外していく
    const w = track.channels[b]!.weight(hz) * Math.max(0, quantile(corr.slice(Math.round(0.9 * GRID)), 1)) ** 2 + 1e-6
    corr.forEach((c, i) => (shape[i]! += w * c))
    total += w
  })
  // m 周期離れた山を、近いほうから順にたどる
  const far = Math.min(12, Math.floor(bands[0]!.length / GRID / 3))
  const repeat: Record<number, number> = { 2: 0, 3: 0, 4: 0 }
  let trim = 1
  if (far >= 8) {
    const peaks = bands.map(() => [] as number[])
    let step = GRID
    for (let m = 1; m <= far; m++) {
      const near = Array.from({ length: 11 }, (_, i) => Math.round(m * step) - 5 + i)
      const sums = near.map(lag => bands.map(x => correlate(x, lag)))
      const strength = sums.map(v => v[0]! + v[1]! + v[2]!)
      const at = strength.indexOf(Math.max(...strength))
      step = near[at]! / m
      peaks.forEach((p, b) => p.push(sums[at]![b]!))
    }
    trim = GRID / step
    // 個性がどの帯域に出るかは決まっていないので、いちばんはっきりした帯域で見る。1.5 は、選んだぶんの割り引き
    for (const n of [2, 3, 4]) repeat[n] = Math.max(0, ...peaks.map(p => periodicity(p, n) - 1.5))
  }
  return { shape: shape.map(v => v / total), repeat, trim }
}

/** 並び p（p[0] が 1 周期ずれ）が n 個ごとに持ち上がるか。なだらかな減衰を除いた残りで、持ち上がりを入れると誤差がどれだけ減るかを対数尤度で返す */
function periodicity(p: number[], n: number): number {
  const fit = (cols: ((m: number) => number)[]) => {
    // 正規方程式を掃き出し法で解き、残差の二乗和を返す
    const k = cols.length
    const a = cols.map(ci => [...cols.map(cj => p.reduce((t, _, i) => t + ci(i + 1) * cj(i + 1), 0)), p.reduce((t, v, i) => t + ci(i + 1) * v, 0)])
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) {
        if (j === i) continue
        const q = a[j]![i]! / a[i]![i]!
        for (let c = i; c <= k; c++) a[j]![c]! -= q * a[i]![c]!
      }
    }
    const x = a.map((row, i) => row[k]! / row[i]!)
    return { x, err: p.reduce((t, v, i) => t + (v - cols.reduce((s, c, j) => s + x[j]! * c(i + 1), 0)) ** 2, 0) }
  }
  const slope = [() => 1, (m: number) => m, (m: number) => m * m]
  const plain = fit(slope)
  const comb = fit([...slope, m => (m % n === 0 ? 1 : 0)])
  if (comb.x[3]! <= 0) return 0
  // 測定そのものの揺れ（相関で 0.01 ほど）より細かい当てはまりは数えない
  return (p.length / 2) * Math.log((plain.err + p.length * 1e-4) / (comb.err + p.length * 1e-4))
}

/** 幅 s の山が等間隔に並ぶときの、ずれ d（サイクル）での相関。円周の上で足す */
function bump(d: number, s: number): number {
  const u = d - Math.round(d)
  return Math.exp((-u * u) / (4 * s * s))
}

interface Model {
  /** どの気筒も同じ強さのときの相関、気筒の個性ぶん（自分自身とだけ合う成分）、強い爆発と弱い爆発が 1 サイクルおきに来るぶん */
  even: Float64Array
  own: Float64Array
  turn: Float64Array
  even0: number
  own0: number
}
const models = new Map<string, Model[]>()

/** 山の幅ごとの理論形。隣の爆発と溶け合う幅では何気筒でも 1 発に見えてしまうので、幅は間隔の 1/3 までとする */
function modelsOf({ at }: Layout, ratio: number, size: number): Model[] {
  const key = `${at} ${ratio}`
  const kept = models.get(key)
  if (kept) return kept
  const narrowest = Math.min(0.4, ...at.map((a, i) => (at[i + 1] ?? 1) - a))
  const made = [0.05, 0.08, 0.12, 0.17, 0.23, 0.3].map(w => {
    const s = w * narrowest
    // 山 1 つの 1 サイクル平均
    const floor = Math.min(1, 2 * s * Math.sqrt(Math.PI))
    const pairs = at.flatMap(a => at.map(b => a - b))
    const sum = (v: number) => pairs.reduce((t, d) => t + bump(v - d, s) - floor, 0)
    const lags = Float64Array.from({ length: size }, (_, i) => (i / GRID) * ratio)
    return {
      even: lags.map(sum),
      own: lags.map(v => at.length * (bump(v, s) - floor)),
      turn: lags.map(v => pairs.reduce((t, d) => t + bump(v - d, s) * (Math.round(v - d) % 2 ? -1 : 1), 0)),
      even0: sum(0),
      own0: at.length * (1 - floor),
    }
  })
  models.set(key, made)
  return made
}

/** 気筒ごとの強さの差と、1 サイクルおきの強弱の、試す大きさ */
const SPREADS = [0, 0.02, 0.06, 0.15, 0.3]
const TURNS = [0, 0.05, 0.15, 0.35]
/** 1 サイクルおきの強弱を使ったときの割り引き。アイドリングの単気筒や 2 気筒の 3 割ほどに出る。なめらかに回る 3・4 気筒には使わない */
const TURN_COST = 1.1

/** 指紋に対する、その配列の当てはまりの悪さ。山の幅、気筒ごとの強さの差、雑音の量は、いちばん合うように決める */
function mismatch(seen: Float64Array, layout: Layout, ratio: number): number {
  const from = Math.round(0.12 * GRID)
  let best = Infinity
  for (const { even, own, turn, even0, own0 } of modelsOf(layout, ratio, seen.length)) {
    for (const spread of layout.at.length > 1 ? SPREADS : [0]) {
      for (const flip of layout.at.length > 2 ? [0] : TURNS) {
        const scale = even0 + spread * own0 + flip * layout.at.length
        let xy = 0
        let xx = 0
        let yy = 0
        for (let i = from; i < seen.length; i++) {
          const m = (even[i]! + spread * own[i]! + flip * turn[i]!) / scale
          xy += seen[i]! * m
          xx += m * m
          yy += seen[i]! ** 2
        }
        const gain = clamp(xy / xx, 0, 1)
        const err = yy - 2 * gain * xy + gain * gain * xx
        // 気筒差だけで説明しようとする当てはめは、あり得なくはないが不自然とみなす
        const share = (spread * own0) / scale
        best = Math.min(best, err / (seen.length - from) / 0.004 + 6 * share * share + (flip ? TURN_COST : 0))
      }
    }
  }
  return best
}

/** 一般的なアイドリングの中心と、ばらつき（対数） */
const IDLE_RPM = 1250
const IDLE_SPREAD = 0.24
/** いちばん低い安定した回転が、アイドリングではない（走行中や、ふかしたまま）割合 */
const NOT_IDLE = 0.08

/** 録音の中でいちばん低い安定した回転としての、ありそうさ（対数）。中心で 0 */
function idlePrior(rpm: number): number {
  const off = Math.log(rpm / IDLE_RPM) / IDLE_SPREAD
  // アイドリングでない場合は 1,500〜7,000 rpm のどこでもあり得るとする
  const riding = rpm > 1500 ? NOT_IDLE * Math.min(1, (7000 / rpm) ** 4) : 0
  return Math.log((1 - NOT_IDLE) * Math.exp((-off * off) / 2) + riding + 1e-5)
}

/** 録音の中の最高回転としての、ありそうさ（対数）。回り切る回転を超えるほど下がる。ふかしが低いほうは、軽くふかしただけのことも多いので少しだけ下げる */
function peakPrior(rpm: number, limit: number, revved: boolean): number {
  const over = Math.max(0, rpm - limit) / 1000
  const shy = revved ? Math.min(0, Math.log(rpm / (0.3 * limit))) : 0
  return -Math.min(10, (over * over) / 2) - Math.min(1, (shy * shy) / 2)
}

/** 市場での多さ（対数）。3 気筒と、等間隔でない 4 気筒は目立って少ない */
const common = ({ kind, at }: Layout) => (kind === 'triple' ? -0.7 : kind === 'four' && at[1] !== 1 / 4 ? -1 : 0)

/** 次数の並び。1 次 = 追った周波数 */
export interface Orders {
  /** 1/12 次きざみの、周りの強い次数に対する大きさ（自然対数）。測れなかった所は NaN */
  level: Float64Array
  /** どの読み方でも音が出ないはずの次数で測った、雑音の高さ */
  floor: number
  /** 手がかりとしての重み。同じ回転ばかりだと、マフラーの共鳴と気筒の並びの区別がつかないので軽くする */
  weight: number
}
const TWELFTH = 12
const TOP_ORDER = 10
const WINDOW = 1024

/** 回転に合わせて波形を並べ直し（1 窓 = 12 周期）、Hann 窓 FFT で次数ごとの強さを測る。回転の高さごとに平均してから、さらに平均する */
export function orders(top: Float32Array, rate: number, hz: Float32Array): Orders | null {
  const levels = [bandpass(top, rate, 50, 0)]
  while (levels.length < 6) levels.push(halve(levels.at(-1)!))
  const size = (TOP_ORDER + 2) * TWELFTH + 1
  const zones = new Map<number, { sum: Float64Array; count: Float64Array }>()
  const cut = new Float32Array(WINDOW)
  const power = new Float32Array(WINDOW / 2 + 1)
  const grid = WINDOW / TWELFTH
  for (let f = 0; f < hz.length; f++) {
    if (!hz[f]) continue
    const times: number[] = []
    for (let phase = 0; f < hz.length && hz[f]; f++) {
      const next = phase + hz[f]! * HOP
      for (let k = Math.ceil(phase * grid); k < next * grid; k++) times.push(f * HOP + (k / grid - phase) / hz[f]!)
      phase = next
    }
    for (let s = 0; s + WINDOW <= times.length; s += WINDOW / 4) {
      const base = TWELFTH / (times[s + WINDOW - 1]! - times[s]!)
      // 低い回転では、低い次数がスマホのマイクで拾えない
      if (base < 18) continue
      const zone = Math.round(4 * Math.log2(base))
      if (!zones.has(zone)) zones.set(zone, { sum: new Float64Array(size), count: new Float64Array(size) })
      const { sum, count } = zones.get(zone)!
      let level = 0
      while (level < 5 && rate / 2 ** level > grid * base) level++
      const x = levels[level]!
      const r = rate / 2 ** level
      for (let i = 0; i < WINDOW; i++) {
        const p = times[s + i]! * r
        const j = Math.floor(p)
        cut[i] = (x[j] ?? 0) + ((x[j + 1] ?? 0) - (x[j] ?? 0)) * (p - j)
      }
      powerSpectrum(cut, 0, WINDOW, WINDOW, power)
      const whole = power.subarray(TWELFTH / 2, TOP_ORDER * TWELFTH).reduce((a, b) => a + b, 1e-20)
      for (let m = 2; m < size; m++) {
        const h = (m / TWELFTH) * base
        if (h < 60 || h > 0.4 * r) continue
        sum[m]! += Math.max(power[m - 1]!, power[m]!, power[m + 1]!) / whole
        count[m]!++
      }
    }
  }
  const seen = [...zones.values()].filter(z => Math.max(...z.count) >= 3)
  if (!seen.length) return null
  const mean = Float64Array.from({ length: size }, (_, m) => {
    const v = seen.filter(z => z.count[m]! >= 3).map(z => z.sum[m]! / z.count[m]!)
    return v.length ? v.reduce((a, b) => a + b) / v.length : NaN
  })
  // 音色による全体の傾きを除くため、前後 2.5 次の中でいちばん強い次数と比べる
  const level = mean.map((v, m) => Math.max(-5, Math.log(v / Math.max(...mean.subarray(Math.max(0, m - 30), m + 31).filter(n => !Number.isNaN(n))))))
  const quiet = [...level].filter((v, m) => m % 2 && m % 3 && !Number.isNaN(v))
  return { level, floor: quiet.length ? median(quiet) : 0, weight: 0.5 * Math.min(1, (seen.length - 1) / 4) }
}

/** 次数の並びに対する、その配列のありそうさ（対数）。音の出る次数は共鳴で大きく上下するので、幅を持たせて見る */
function harmony({ level, floor }: Orders, { at }: Layout, ratio: number): number {
  const silent = (v: number) => -0.7 - Math.min(5, Math.max(0, (v - floor - 0.4) / 0.8) ** 2 / 2)
  let sum = 0
  // 気筒の個性でだけ現れる次数。4 気筒では、2 気筒ずつの組の個性（偶数次）と 1 気筒ずつの個性（奇数次）を分ける
  const traits = [[0, 0], [0, 0]] as [number, number][]
  for (let m = 2; m <= TOP_ORDER * TWELFTH; m++) {
    const v = level[m]!
    if (Number.isNaN(v) || (m % 3 && m % 4)) continue
    const k = m / TWELFTH / ratio
    const order = Math.round(k)
    if (Math.abs(k - order) > 0.02) {
      sum += silent(v)
      continue
    }
    const [x, y] = [Math.cos, Math.sin].map(f => at.reduce((s, a) => s + f(2 * Math.PI * order * a), 0) / at.length) as [number, number]
    const strong = x * x + y * y
    if (strong > 0.05) sum += -1.1 - Math.min(5, ((v - 0.5 * Math.log(strong) + 0.8) / 1.2) ** 2 / 2)
    else {
      const t = traits[at.length === 4 && order % 2 === 0 ? 1 : 0]!
      t[0] += silent(v)
      t[1] -= 1.6
    }
  }
  // 個性は「まったく聞こえない」か「強さはばらばらだが、どの次数にも現れる」かのどちらか
  for (const [hidden, heard] of traits) if (heard) sum += Math.max(hidden + Math.log(0.2), heard + Math.log(0.8))
  return sum
}

/** 録音全体としての、その読み方のありそうさ（対数）。idle と peak は追った周波数（Hz）。4 ストロークとして読む */
function score({ shape, repeat, orders }: Print, idle: number, peak: number, layout: Layout, ratio: number): number {
  const rpm = idle * ratio * 120
  // 気筒の個性は、3 つか 4 つごとに戻ってくるときだけ数える。2 つごとは、1 気筒の強弱と区別がつかない
  const own = Math.min(8, [3, 4].includes(Math.round(1 / ratio)) ? repeat[Math.round(1 / ratio)]! : 0)
  const rev = orders ? orders.weight * harmony(orders, layout, ratio) : 0
  return own + rev - mismatch(shape, layout, ratio) + common(layout) + idlePrior(rpm) + peakPrior(peak * ratio * 120, layout.limit, peak > 1.4 * idle)
}

export function readings(print: Print, idle: number, peak: number): Reading[] {
  // 2 サイクルで 1 周期になるのは、強弱が 1 サイクルおきに来る単気筒と 2 気筒だけ
  const possible = (layout: Layout) => RATIOS.filter(r => idle * r * 120 > 450 && idle * r * 120 < 9000 && (r <= 1 || layout.at.length < 3))
  return LAYOUTS.flatMap(layout => possible(layout).map(ratio => ({ layout, ratio, score: score(print, idle, peak, layout, ratio) }))).sort((a, b) => b.score - a.score)
}

/** 自動の読みとの差がこれより小さければ、自動判定でも有力だった候補とみなす（対数。確からしさで 1/5 ほど） */
const CLOSE = 1.5

/** 1 サイクルに何度の繰り返しに聞こえるか。単気筒と不等間隔の 2 気筒は、どちらも 1 サイクルに 1 度の大きな繰り返しになる */
const lumps = (at: number[]) => (at.length === 2 && at[1] !== 1 / 2 ? 1 : at.length)

/**
 * 手動で気筒を選んだときの読み方。
 * 自動判定でも有力だった候補なら、その読み方をそのまま使う。
 * そうでなければ、1 秒あたりの爆発の数は実測のまま動かさず、気筒数で割り直す（単気筒と 2 気筒どうしは、聞こえる繰り返しの数で割り直す）。
 */
export function convert(ranked: Reading[], kind: EngineKind): { at: number[]; ratio: number } {
  const best = ranked[0]!
  const own = ranked.find(r => r.layout.kind === kind)
  if (own && own.score > best.score - CLOSE) return { at: own.layout.at, ratio: own.ratio }
  const from = best.layout.at
  const at = kind === 'twin' && best.layout.kind === 'vtwin' ? [0, 1 / 4] : LAYOUTS.find(l => l.kind === kind)!.at
  const count = from.length < 3 && at.length < 3 ? lumps : (v: number[]) => v.length
  return { at, ratio: (best.ratio * count(from)) / count(at) }
}
