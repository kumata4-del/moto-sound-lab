import type { Strike } from '../types.ts'
import { clamp, deviation, mean, median } from './math.ts'

/**
 * 爆発を 1 発ずつ拾う。
 *
 * まず、点火の並びどおりの櫛を包絡に当て、サイクルの頭がどこに来れば全体でいちばん合うかを動的計画法で決める。
 * 1 発抜けても前後の間隔から位置が決まるので、失火の数え落としや数え過ぎが起きにくい。
 * 次に、ゆっくり回っている所では、1 発の平均の形をずらしながら当てて、時刻と強さを測り直す。
 * 測り直しは 4 つの帯域で別々にも行う。雑音は帯域ごとにばらばらに動くので、共通して動いた分だけが本物のむらになる。
 */

/** 予定の間隔からのずれを嫌う強さ */
const TIGHT = 120
/** 爆発の間隔（秒）がこれより短いと、1 発ずつの時刻は測れない */
export const SLOW = 0.013
/** 1 発の形を表す点の数と、前後にずらしてみる点の数。間隔の 90% を POINTS 点で表す */
const POINTS = 32
const REACH = 12
/** 普段の強さのこの割合に届かなければ、その帯域では聞こえなかったとみなす */
const FAINT = 0.16
/** 1 発ぶんの平均の音の、山と谷の差（平均の大きさを 1 とする）がこれより小さければ、隣の爆発の音と重なっていて、1 発抜けても分からない */
const DISTINCT = 1.5

export interface Beat {
  strikes: Strike[]
  /** 実測した点火位置（サイクル）。先頭は 0。回転が速すぎて 1 発ずつ測れなければ空 */
  at: number[]
  /** 1 発抜ければ分かるほど、爆発の音が 1 発ずつ分かれているか */
  distinct: boolean
  /** from〜to 秒での、時刻のばらつき（サイクル）。測れなければ null */
  scatter: (from: number, to: number) => number | null
}

interface Hit {
  /** 予定の位置（標本）と、そこでの 1 サイクルの長さ */
  i: number
  period: number
  cycle: number
  j: number
}

/**
 * envelope は爆発の盛り上がり、layers はその帯域別（どちらも rate Hz）。cycleHz は hop 秒ごとのサイクル周波数（0 は不明）、at は点火の並び。
 * steady は、点火位置を測るのに使う区間（フレーム番号）
 */
export function findStrikes(envelope: Float32Array, layers: Float32Array[], rate: number, cycleHz: Float32Array, hop: number, at: number[], steady: { from: number; to: number }): Beat {
  const n = envelope.length
  const hzAt = (i: number) => {
    const p = clamp(i / rate / hop, 0, cycleHz.length - 1)
    const a = cycleHz[Math.floor(p)]!
    const b = cycleHz[Math.min(cycleHz.length - 1, Math.floor(p) + 1)]!
    return a && b ? a + (b - a) * (p % 1) : a || b
  }
  // 平方根で縮めて、大きな 1 発に引きずられないようにする
  const root = (x: Float32Array) => x.map(v => Math.sqrt(Math.max(0, v)))
  const shape = root(envelope)
  const hits: Hit[] = []
  let cycle = 0
  for (let f = 0; f < cycleHz.length; f++) {
    if (!cycleHz[f]) continue
    const from = f
    while (f < cycleHz.length && cycleHz[f]) f++
    const heads = follow(shape, Math.floor(from * hop * rate), Math.min(n, Math.floor(f * hop * rate)), rate, hzAt, at)
    heads.forEach((head, k) => {
      const next = heads[k + 1]
      const period = next ? next - head : rate / hzAt(head)
      at.forEach((a, j) => hits.push({ i: head + a * period, period, cycle, j }))
      cycle++
    })
    // 途切れた前後は、別のサイクルとして数える
    cycle++
  }

  const gap = Math.min(...at.map((a, j) => (at[j + 1] ?? 1) - a))
  const slow = hits.filter(h => (h.period * gap) / rate >= SLOW)
  const resolved = slow.length >= 8
  const isCalm = (h: Hit) => h.i / rate >= steady.from * hop && h.i / rate < steady.to * hop
  const calm = slow.filter(isCalm).length >= 4 * at.length ? isCalm : () => true
  const whole = resolved ? survey(shape, slow, calm, gap, at) : null
  const split = resolved ? layers.map(x => survey(root(x), slow, calm, gap, at)) : []
  const order = new Map(slow.map((h, k) => [h, k]))
  // 4 つの帯域のうち 3 つで聞こえなければ、抜けとする。管の響きが残る帯域もあるので、2 つでほぼ無音なら、3 つめは半分より弱いだけでよい
  const silent = (k: number) => {
    const [, second, third] = split.map(s => s.amp[k]!).sort((x, y) => x - y)
    return third! < FAINT || (second! < 0.1 && third! < 0.5)
  }

  const strikes = hits.map((h): Strike => {
    const k = whole ? order.get(h) : undefined
    const seat = whole?.seats[h.j] ?? h.j / at.length
    if (!whole || k === undefined) {
      const i = h.i + (whole ? whole.seats[h.j]! - at[h.j]! : 0) * h.period
      let amp = 0
      for (let q = -2; q <= 2; q++) amp += Math.max(0, sample(envelope, i + 0.075 * q * gap * h.period)) / 5
      return { t: i / rate, cycle: h.cycle, angle: whole ? seat : at[h.j]!, amp, miss: false }
    }
    const t = (h.i + whole.shift[k]! * h.period) / rate
    // 加減速の途中は強さが急に変わるので、抜けかどうかを決めない
    const f = Math.round(t / hop)
    const near = cycleHz.subarray(Math.max(0, f - 12), f + 13)
    const settled = near.length === 25 && Math.max(...near) < 1.35 * Math.min(...near)
    const miss = settled && silent(k)
    // 抜けた爆発は時刻を測れないので、その気筒の普段の角度に置く
    const late = miss || Number.isNaN(whole.late[k]!) ? 0 : whole.late[k]!
    return { t, cycle: h.cycle, angle: (((seat + late) % 1) + 1) % 1, amp: whole.amp[k]!, miss }
  })
  if (!resolved) usual(hits, strikes.map(s => s.amp), at.length).forEach((a, k) => (strikes[k]!.amp = a))
  else {
    const fast = hits.flatMap((h, k) => (order.has(h) ? [] : [k]))
    usual(fast.map(k => hits[k]!), fast.map(k => strikes[k]!.amp), at.length).forEach((a, q) => (strikes[fast[q]!]!.amp = a))
  }
  const missed = new Set(slow.filter((_, k) => silent(k)))
  return {
    // 最後のサイクルのうち、録音の終わりより先に並べた分は捨てる
    strikes: strikes.filter(s => s.t < n / rate).sort((a, b) => a.t - b.t),
    at: whole?.seats ?? [],
    distinct: (whole?.depth ?? 0) >= DISTINCT,
    scatter: (from, to) => {
      const inside = slow.flatMap((h, k) => (h.i / rate >= from && h.i / rate < to && !missed.has(h) ? [k] : []))
      // 測れる幅を超えたずれは、時計のほうが合っていない所（追跡の継ぎ目など）なので除く
      const wide = (0.9 * gap * REACH) / POINTS
      return common(split.map(s => inside.map(k => (s.amp[k]! > FAINT && Math.abs(s.late[k]!) < wide ? s.late[k]! : NaN))))
    },
  }
}

/** 強さを、同じ気筒の前後 8 サイクルの中央値を 1 として表す。そこで半分も鳴っていない気筒は、静けさを普段とみなさないよう、いちばん強い気筒と比べる */
function usual(hits: Hit[], amps: ArrayLike<number>, cylinders: number): Float64Array {
  const out = new Float64Array(hits.length)
  // どの気筒も 1 サイクルに 1 発ずつあるので、q 番目どうしは同じサイクルになる
  const seats = Array.from({ length: cylinders }, (_, j) => hits.flatMap((h, k) => (h.j === j ? [k] : [])))
  const levels = seats.map(own => own.map((_, q) => median(own.slice(Math.max(0, q - 8), q + 9).map(k => amps[k]!))))
  seats.forEach((own, j) =>
    own.forEach((k, q) => {
      const top = Math.max(...levels.map(l => l[q]!))
      const m = levels[j]![q]! < FAINT * top ? top : levels[j]![q]!
      out[k] = m > 0 ? amps[k]! / m : 1
    }),
  )
  return out
}

/** 帯域どうしで共通して動いた分の標準偏差。測り切れていないぶん（標準誤差）を足して、小さく見せない */
function common(bands: number[][]): number | null {
  const u = bands[0]?.flatMap((_, k) => {
    const v = bands.map(b => b[k]!).filter(x => !Number.isNaN(x))
    const sum = v.reduce((s, x) => s + x, 0)
    return v.length < 2 ? [] : [(sum * sum - v.reduce((s, x) => s + x * x, 0)) / (v.length * (v.length - 1))]
  })
  return !u || u.length < 12 ? null : Math.sqrt(Math.max(0, mean(u)) + deviation(u) / Math.sqrt(u.length))
}

/** 1 本の包絡で、1 発ごとの時刻と強さを測る。shift は予定の位置からのずれ、late は前後の爆発から決まる時計に対する遅れ（どちらもサイクル）、depth は 1 発の平均の音の山と谷の差 */
function survey(shape: Float32Array, hits: Hit[], calm: (h: Hit) => boolean, gap: number, at: number[]): { shift: Float64Array; late: Float64Array; amp: Float64Array; seats: number[]; depth: number } {
  const step = (0.9 * gap) / POINTS
  // 回転が違っても重ねられるよう、周期で伸び縮みさせて読む
  const cuts = hits.map(h => Float32Array.from({ length: POINTS + 2 * REACH }, (_, k) => sample(shape, h.i + (k + 0.5 - REACH - POINTS / 2) * step * h.period)))
  const shift = new Float64Array(hits.length)
  const strength = new Float64Array(hits.length).fill(1)
  const best = new Int32Array(hits.length).fill(REACH)
  const scores = new Float64Array(2 * REACH + 1)
  let depth = 0
  for (let round = 0; round < 2; round++) {
    const template = new Float64Array(POINTS)
    let count = 0
    hits.forEach((h, k) => {
      if (!calm(h) || strength[k]! < 0.5) return
      count++
      for (let q = 0; q < POINTS; q++) template[q]! += cuts[k]![best[k]! + q]!
    })
    const m = mean(template)
    const power = template.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, count) + 1e-20
    depth = (Math.max(...template) ** 2 - Math.min(...template) ** 2) / mean(template.map(v => v * v))
    cuts.forEach((cut, k) => {
      let top = -Infinity
      for (let q = 0; q <= 2 * REACH; q++) {
        let v = 0
        for (let p = 0; p < POINTS; p++) v += cut[q + p]! * (template[p]! - m)
        scores[q] = v / power
        // 予定から離れるほど割り引く。抜けた所で隣の音を拾わないため
        const fair = scores[q]! * (1 - 0.35 * ((q - REACH) / REACH) ** 2)
        if (fair > top) [top, best[k]] = [fair, q]
      }
      const b = best[k]!
      const mid = scores[b]!
      const [l, r] = [scores[b - 1] ?? mid, scores[b + 1] ?? mid]
      const curve = l - 2 * mid + r
      shift[k] = (b - REACH + (curve < 0 ? clamp((l - r) / (2 * curve), -0.5, 0.5) : 0)) * step
      strength[k] = Math.max(0, mid)
    })
  }
  // 気筒ごとの平均のずれを点火位置に移し、残りをゆらぎとする
  const place = at.map((a, j) => {
    const own = hits.flatMap((h, k) => (h.j === j && calm(h) ? [shift[k]!] : []))
    return a + (own.length ? median(own) : 0)
  })
  const seats = place.map(v => v - place[0]!)
  // 包絡を平方根で縮めて測ったので、二乗して元の強さに戻す
  const amp = usual(hits, strength.map(v => v * v), at.length)
  return { shift, late: lateness(hits, shift, amp, seats), amp, seats, depth }
}

/** 前後 3 サイクルの爆発に、回転の加減速まで含めた滑らかな時計（2 次式）を当て、それより何サイクル遅いかを返す。決められない所は NaN */
function lateness(hits: Hit[], shift: Float64Array, amp: Float64Array, seats: number[]): Float64Array {
  const byCycle = new Map<number, number[]>()
  hits.forEach((h, k) => byCycle.get(h.cycle)?.push(k) ?? byCycle.set(h.cycle, [k]))
  return Float64Array.from(hits, (h, k) => {
    const x0 = h.cycle + seats[h.j]!
    const y0 = h.i + shift[k]! * h.period
    const near = [-3, -2, -1, 0, 1, 2, 3].flatMap(d => byCycle.get(h.cycle + d) ?? []).filter(q => amp[q]! > FAINT || q === k)
    if (near.length < 6) return NaN
    // y = a + b x + c x² の最小二乗。x は h からのサイクル数
    const m = [0, 0, 0, 0, 0]
    const y = [0, 0, 0]
    for (const q of near) {
      const x = hits[q]!.cycle + seats[hits[q]!.j]! - x0
      for (let e = 0; e < 5; e++) m[e]! += x ** e
      for (let e = 0; e < 3; e++) y[e]! += (hits[q]!.i + shift[q]! * hits[q]!.period - y0) * x ** e
    }
    const [m0, m1, m2, m3, m4] = m as [number, number, number, number, number]
    const c00 = m2 * m4 - m3 * m3
    const c01 = m2 * m3 - m1 * m4
    const c02 = m1 * m3 - m2 * m2
    const det = m0 * c00 + m1 * c01 + m2 * c02
    if (Math.abs(det) < 1e-9) return NaN
    const a = (c00 * y[0]! + c01 * y[1]! + c02 * y[2]!) / det
    const b = (c01 * y[0]! + (m0 * m4 - m2 * m2) * y[1]! + (m1 * m2 - m0 * m3) * y[2]!) / det
    // 自分自身も当てはめに入っているぶん、ずれが小さく出るのを戻す
    return -a / b / Math.sqrt(Math.max(0.2, 1 - c00 / det))
  })
}

function sample(x: Float32Array, i: number): number {
  const k = Math.floor(i)
  const a = x[k] ?? 0
  return a + ((x[k + 1] ?? a) - a) * (i - k)
}

/** from〜to で、サイクルの頭の位置を並べて返す */
function follow(shape: Float32Array, from: number, to: number, rate: number, hzAt: (i: number) => number, at: number[]): number[] {
  const len = to - from
  const period = Float32Array.from({ length: len }, (_, i) => rate / hzAt(from + i))
  if (len < 3 * period[0]!) return []
  // 前後 1 サイクルの平均と散らばりで割り、音量によらない「山らしさ」にする
  const sum = new Float64Array(shape.length + 1)
  const sq = new Float64Array(shape.length + 1)
  for (let i = 0; i < shape.length; i++) {
    sum[i + 1] = sum[i]! + shape[i]!
    sq[i + 1] = sq[i]! + shape[i]! ** 2
  }
  const peak = Float32Array.from({ length: len }, (_, k) => {
    const i = from + k
    const a = Math.max(0, Math.round(i - period[k]!))
    const b = Math.min(shape.length, Math.round(i + period[k]!) + 1)
    const m = (sum[b]! - sum[a]!) / (b - a)
    const sd = Math.sqrt(Math.max(0, (sq[b]! - sq[a]!) / (b - a) - m * m))
    return (shape[i]! - m) / (sd + 0.05 * m + 1e-9)
  })
  const comb = Float32Array.from({ length: len }, (_, k) => {
    let s = 0
    for (const a of at) {
      const c = k + a * period[k]!
      // 1 標本だけの尖りに寄らないよう、間隔の 1 割ほどをならして読む
      const w = 0.04 * period[k]!
      s += (sample(peak, c - w) + sample(peak, c) + sample(peak, c + w)) / 3
    }
    return s / at.length
  })
  const total = new Float64Array(len)
  const back = new Int32Array(len).fill(-1)
  // 1 サイクルの長さの、予定からのずれの許し幅。隣の爆発へすべらないよう、爆発の間隔の半分より狭くする
  const slack = Math.min(0.25, 0.45 * Math.min(...at.map((a, j) => (at[j + 1] ?? 1) - a)))
  const strains = new Map<number, Float64Array>()
  for (let i = 0; i < len; i++) {
    const t = Math.max(4, Math.round(period[i]!))
    const first = Math.ceil((1 - slack) * t)
    const last = Math.floor((1 + slack) * t)
    let strain = strains.get(t)
    if (!strain) strains.set(t, (strain = Float64Array.from({ length: last - first + 1 }, (_, k) => TIGHT * Math.log((first + k) / t) ** 2)))
    const nearest = i - first
    // 始まりの 1 サイクルだけは、どこから始めてもよい
    let best = i < last ? 0 : -Infinity
    for (let k = Math.min(strain.length - 1, nearest); k >= 0; k--) {
      const v = total[nearest - k]! - strain[k]!
      if (v > best) {
        best = v
        back[i] = nearest - k
      }
    }
    total[i] = (best === -Infinity ? 0 : best) + comb[i]!
  }
  let i = len - 1
  for (let k = Math.max(0, Math.floor(len - period[len - 1]!)); k < len; k++) if (total[k]! > total[i]!) i = k
  const heads: number[] = []
  while (i >= 0) {
    heads.push(from + i)
    i = back[i]!
  }
  return heads.reverse()
}
