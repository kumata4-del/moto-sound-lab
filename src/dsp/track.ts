import { bandpass, clamp, fft, halve, mean, median } from './math.ts'

/**
 * 爆発の繰り返し周波数を 20 ms ごとに追う。
 *
 * 音を帯域に分け、低い回転では包絡（1 発ごとの音の盛り上がり）、高い回転では波形そのものを見る。
 * どの候補周波数も「1 周期 = 32〜64 標本」になるよう標本化周波数を 1/2 ずつ落とした段で調べるので、
 * 10 Hz の単気筒も 400 Hz の 4 気筒も同じ条件で比べられる。
 * 候補ごとに、1 周期ずらした自己相関（倍の読み違いに強い）と、Hann 窓 FFT の倍音積（半分の読み違いに強い）を足し、
 * 録音全体でいちばん筋の通る道を動的計画法で選ぶ。
 */

export const HOP = 0.02
/** 1 オクターブの刻み */
const STEPS = 48
const LEVELS = 7
const BINS = STEPS * LEVELS
/** どの段でも、候補の 1 周期は 32〜64 標本 */
const LAG_MIN = 32
const LAG_MAX = 64
const FFT_LEN = 256
/** 倍音の重み */
const ROOT = Float64Array.from({ length: 9 }, (_, k) => 1 / Math.sqrt(k))
/** 倍音積で読むスペクトルの位置。候補ごとに 谷・山・谷・山…谷 の順。どの段でも同じ位置になる */
const PROBES = (() => {
  const at: number[] = []
  const part: number[] = []
  const count: number[] = []
  for (let j = 0; j < STEPS; j++) {
    const base = (FFT_LEN / LAG_MAX) * 2 ** (j / STEPS)
    const harmonics = Math.min(8, Math.floor((FFT_LEN / 2 - 1) / base - 0.5))
    count.push(harmonics)
    for (let h = 0.5; h <= harmonics + 0.5; h += 0.5) {
      at.push(Math.floor(h * base))
      part.push((h * base) % 1)
    }
  }
  return { at: Int32Array.from(at), part: Float64Array.from(part), count }
})()
/** 模様の動きを測る範囲（1 フレームあたりの刻み。毎秒 10 オクターブぶん） */
const REACH = 10
/** 雑音だけの音では、いちばん良い道でも点数の平均は 0.08〜0.11、1 秒の平均で 0.15 を超えない（実車は 0.15〜0.4） */
const SILENT = 0.13
/** 型との一致（下の VIVID ぶんを含む）がこれより低い所は、エンジンの音が聞こえないとみなす。実車で合っている所は 0.5〜0.9。下げると当たりは少し増えるが、大きく外す所がその倍増える */
const UNLIKE = 0.3
/** 型との一致に、模様そのものの濃さを足す割合。ふかしている間は音色が変わって型と合いにくいので、はっきり聞こえている線を助ける */
const VIVID = 0.3
/** 型の範囲（刻み）。追う周波数の 1/3 倍から 10 倍まで */
const TYPE_LOW = -72
const TYPE_HIGH = 160

/** 1〜4 倍の周波数までの刻み */
const TIMES = [1, 2, 3, 4].map(n => Math.round(STEPS * Math.log2(n)))

/** 解析全体の進み具合 0〜1 を受け取る。割合は、60 秒の録音で各段階にかかる時間を測って決めた */
export type Step = (done: number) => void

export interface Track {
  hop: number
  /** 繰り返し周波数 Hz。見つからない所は 0 */
  hz: Float32Array
  channels: Channel[]
}

export interface Channel {
  /** 段ごとの波形。包絡の系列では音圧の絶対値を均したもの */
  levels: Float32Array[]
  envelope: boolean
  weight: (hz: number) => number
}

/** hz が a で 0、b で 1 になる坂（対数目盛） */
const ramp = (hz: number, a: number, b: number) => clamp(Math.log(hz / a) / Math.log(b / a), 0, 1)

function pyramid(x: Float32Array): Float32Array[] {
  const levels = [x]
  while (levels.length < LEVELS) levels.push(halve(levels.at(-1)!))
  return levels
}

export function channelsOf(top: Float32Array, rate: number): Channel[] {
  const bands = [[40, 160], [160, 500], [500, 1500], [1500, 5000]].map(([lo, hi]) => bandpass(top, rate, lo!, hi!))
  // 包絡は、その帯域の搬送波より十分に遅い繰り返しにだけ使える
  const limits = [[28, 50], [80, 160], [200, 400], [400, 800]]
  const envelopes = bands.map((b, i) => ({
    levels: pyramid(b.map(Math.abs)),
    envelope: true,
    weight: (hz: number) => 1 - ramp(hz, limits[i]![0]!, limits[i]![1]!),
  }))
  const body = bandpass(top, rate, 40, 500)
  return [
    ...envelopes,
    { levels: pyramid(body), envelope: false, weight: hz => ramp(hz, 30, 60) },
    { levels: pyramid(bands[2]!), envelope: false, weight: hz => ramp(hz, 60, 120) },
  ]
}

/** 候補の周波数。0 番がいちばん低い */
const binHz = (bin: number, rate: number) => (rate / 2 ** (LEVELS - 1) / LAG_MAX) * 2 ** (bin / STEPS)

/** 全フレーム × 全候補の点数。both は自己相関と倍音積の平均、corr は自己相関だけ */
export function salience(channels: Channel[], rate: number, frames: number, step: Step) {
  const both = new Float32Array(frames * BINS)
  const corr = new Float32Array(frames * BINS)
  const MID = FFT_LEN / 2
  const seg = channels.map(() => new Float64Array(FFT_LEN))
  const spec = channels.map(() => new Float64Array(MID + 1))
  const sum = new Float64Array(FFT_LEN + 1)
  const sq = new Float64Array(FFT_LEN + 1)
  const ncc = new Float64Array(LAG_MAX + 2)
  const mag = new Float64Array(PROBES.at.length)
  const re = new Float64Array(FFT_LEN)
  const im = new Float64Array(FFT_LEN)
  const hann = Float64Array.from({ length: FFT_LEN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / FFT_LEN))
  for (let level = 0; level < LEVELS; level++) {
    const r = rate / 2 ** level
    const first = (LEVELS - 1 - level) * STEPS
    const hz = Float64Array.from({ length: STEPS }, (_, j) => binHz(first + j, rate))
    // この段の周波数で意味のある系列だけを使う
    const used = channels.flatMap(ch => {
      const w = hz.map(ch.weight)
      if (w[0]! <= 0 && w[STEPS - 1]! <= 0) return []
      let energy = 0
      const x = ch.levels[level]!
      for (let i = 0; i < x.length; i += 4) energy += ch.envelope ? Math.max(0, x[i]!) : x[i]! ** 2
      // 包絡は平方根で圧縮し、1 発だけ大きい音に引きずられないようにする。前後は無音で延長しておく
      const padded = new Float32Array(x.length + 2 * FFT_LEN)
      for (let i = 0; i < x.length; i++) padded[i + FFT_LEN] = ch.envelope ? Math.sqrt(Math.max(0, x[i]!)) : x[i]!
      return [{ x: padded, w, floor: (0.02 * energy) / Math.max(1, x.length / 4) }]
    })
    const total = hz.map((_, j) => used.reduce((t, u) => t + u.w[j]!, 0))
    // 低い段ほど窓が長く（最長 0.74 秒）、点数はゆっくりしか変わらない。窓の 1/4 より細かくは調べず、間は直線で埋める
    const stride = Math.max(1, 2 ** (level - 3))
    for (let f = 0, last = -1; last < frames - 1; last = f, f = Math.min(frames - 1, f + stride)) {
      const from = Math.min(Math.round(f * HOP * r) - MID + FFT_LEN, used[0]!.x.length - FFT_LEN)
      for (let c = 0; c < used.length; c++) {
        const s = seg[c]!
        const x = used[c]!.x
        for (let i = 0; i < FFT_LEN; i++) s[i] = x[from + i]!
      }
      // 実数の系列 2 本を 1 回の複素 FFT で済ませる
      for (let c = 0; c < used.length; c += 2) {
        const sa = seg[c]!
        const sb = c + 1 < used.length ? seg[c + 1]! : null
        const ma = mean(sa)
        const mb = sb ? mean(sb) : 0
        for (let i = 0; i < FFT_LEN; i++) {
          re[i] = (sa[i]! - ma) * hann[i]!
          im[i] = sb ? (sb[i]! - mb) * hann[i]! : 0
        }
        fft(re, im)
        for (let k = 0; k <= MID; k++) {
          const n = (FFT_LEN - k) % FFT_LEN
          spec[c]![k] = Math.sqrt((re[k]! + re[n]!) ** 2 + (im[k]! - im[n]!) ** 2)
          if (sb) spec[c + 1]![k] = Math.sqrt((im[k]! + im[n]!) ** 2 + (re[n]! - re[k]!) ** 2)
        }
      }
      const at = f * BINS + first
      for (let c = 0; c < used.length; c++) {
        const { w, floor } = used[c]!
        const s = seg[c]!
        for (let i = 0; i < FFT_LEN; i++) {
          sum[i + 1] = sum[i]! + s[i]!
          sq[i + 1] = sq[i]! + s[i]! * s[i]!
        }
        for (let lag = LAG_MIN - 1; lag <= LAG_MAX + 1; lag++) {
          const n = Math.round(1.5 * lag)
          const a = MID - ((lag + n) >> 1)
          const b = a + lag
          let cross = 0
          for (let i = a; i < a + n; i++) cross += s[i]! * s[i + lag]!
          const ma = (sum[a + n]! - sum[a]!) / n
          const mb = (sum[b + n]! - sum[b]!) / n
          const va = (sq[a + n]! - sq[a]!) / n - ma * ma
          const vb = (sq[b + n]! - sq[b]!) / n - mb * mb
          ncc[lag] = (cross / n - ma * mb) / (Math.sqrt(Math.max(0, va * vb)) + floor)
        }
        const p = spec[c]!
        for (let i = 0; i < mag.length; i++) {
          const k = PROBES.at[i]!
          mag[i] = p[k]! + (p[k + 1]! - p[k]!) * PROBES.part[i]!
        }
        for (let j = 0, i = 0; j < STEPS; j++) {
          const lag = LAG_MAX * 2 ** (-j / STEPS)
          const k = Math.floor(lag)
          let product = 0
          let weight = 0
          let valley = mag[i++]!
          for (let h = 1; h <= PROBES.count[j]!; h++) {
            const peak = mag[i++]!
            const next = mag[i++]!
            const side = (valley + next) / 2
            // 山と谷の比の対数を ±1 に丸めたもの。その重み付き和が、谷で正規化した倍音積（HPS）の対数にあたる
            product += ((peak - side) / (peak + side + 1e-12)) * ROOT[h]!
            weight += ROOT[h]!
            valley = next
          }
          const share = w[j]! / total[j]!
          const c = share * (ncc[k]! + (ncc[k + 1]! - ncc[k]!) * (lag - k))
          corr[at + j]! += c
          both[at + j]! += (c + (share * product) / weight) / 2
        }
      }
      for (const map of [both, corr]) {
        const back = (f - last) * BINS
        for (let g = last + 1; g < f; g++) {
          const q = (f - g) / (f - last)
          for (let j = 0, i = g * BINS + first; j < STEPS; j++, i++) map[i] = q * map[at - back + j]! + (1 - q) * map[at + j]!
        }
      }
    }
    // 下の 2 段は一瞬で終わる
    step(0.1 + 0.05 * Math.min(5, level + 1))
  }
  return { both, corr }
}

/**
 * 1 フレームごとに、点数の模様が周波数方向へ何刻み動いたか。
 * 回転が変わると、本当の周波数もその 1/2 や 4 倍も、対数目盛の上では同じだけ動く。
 * これを先に測っておけば、道の途中で別の倍率へ滑り移ると損をする。
 */
function drift(s: Float32Array, frames: number): Float32Array {
  const span = 2 * REACH
  const corr = Array.from({ length: frames }, () => new Float64Array(2 * span + 1))
  for (let f = 1; f < frames - 1; f++) {
    const a = (f - 1) * BINS
    const b = (f + 1) * BINS
    for (let d = -span; d <= span; d++) {
      let c = 0
      for (let i = Math.max(0, -d); i < BINS - Math.max(0, d); i++) if (s[a + i]! > 0 && s[b + i + d]! > 0) c += s[a + i]! * s[b + i + d]!
      corr[f]![d + span] = c
    }
  }
  return Float32Array.from({ length: frames }, (_, f) => {
    const sums = new Float64Array(2 * span + 1)
    for (let n = Math.max(0, f - 2); n <= Math.min(frames - 1, f + 2); n++) corr[n]!.forEach((c, i) => (sums[i]! += c))
    let best = span
    for (let i = 0; i < sums.length; i++) if (sums[i]! > sums[best]!) best = i
    return (best - span) / 2
  })
}

/** 道の選び方。silent は周期なしとしたときの 1 フレームの点数、change は周期のありなしを切り替える代償、strain(d) は模様の動きから d 刻み外れた代償（reach まで） */
interface Taste {
  silent: number
  change: number
  reach: number
  strain: (d: number) => number
}

/** 点数の合計から代償を引いた値が最大の道を選ぶ。path は候補の番号、-1 は周期なし */
function bestPath(s: Float32Array, frames: number, shift: Float32Array, { silent, change, reach, strain }: Taste) {
  const from = new Int16Array(frames * (BINS + 1))
  let now = new Float64Array(BINS + 1)
  let next = new Float64Array(BINS + 1)
  const cost = new Float64Array(2 * reach + 1)
  for (let f = 0; f < frames; f++) {
    // 動きの見積もりは半刻みなので、行き先がどこでも代償の並びは同じになる
    const first = Math.ceil(-shift[f]! - reach)
    const count = Math.floor(-shift[f]! + reach) - first + 1
    for (let k = 0; k < count; k++) cost[k] = strain(Math.abs(first + k + shift[f]!))
    let top = 0
    for (let b = 1; b < BINS; b++) if (now[b]! > now[top]!) top = b
    for (let b = 0; b < BINS; b++) {
      let best = now[BINS]! - change
      let arg = BINS
      const base = b + first
      for (let k = Math.max(0, -base); k < count && base + k < BINS; k++) {
        const v = now[base + k]! - cost[k]!
        if (v > best) {
          best = v
          arg = base + k
        }
      }
      next[b] = best + s[f * BINS + b]!
      from[f * (BINS + 1) + b] = arg
    }
    const drop = now[top]! - change > now[BINS]!
    next[BINS] = (drop ? now[top]! - change : now[BINS]!) + silent
    from[f * (BINS + 1) + BINS] = drop ? top : BINS
    ;[now, next] = [next, now]
  }
  const path = new Int16Array(frames)
  let b = 0
  for (let i = 1; i <= BINS; i++) if (now[i]! > now[b]!) b = i
  const total = now[b]!
  for (let f = frames - 1; f >= 0; f--) {
    path[f] = b === BINS ? -1 : b
    b = from[f * (BINS + 1) + b]!
  }
  return { path, total }
}

/**
 * 1 回目の追跡。
 * 多気筒は「1 発ごと」にも「気筒がひと回りするごと」にも繰り返すので、回転が変わるとどちらかへ乗り移りやすい。
 * 「周期そのもの、またはその n 倍が鳴っていればよい」という見方を n = 1〜4 で別々に追い、もっとも点の高い道を採る。
 */
function firstPath(s: Float32Array, frames: number, shift: Float32Array): Int16Array {
  let best = { path: new Int16Array(frames), total: -Infinity }
  for (const up of TIMES) {
    const e = new Float32Array(s.length)
    for (let f = 0; f < frames; f++) {
      // 同点なら周波数の高いほう（短い周期での説明）を採る
      for (let b = 0, i = f * BINS; b < BINS; b++, i++) e[i] = (b + up < BINS ? Math.max(s[i]!, s[i + up]!) : s[i]!) + (0.005 * b) / STEPS
    }
    // 1 刻みまでのずれは測定の揺れとして軽く、その先は別の倍率へ滑り移る動きとして重くする
    const { path, total } = bestPath(e, frames, shift, { silent: SILENT, change: 3, reach: 4, strain: d => 0.04 * d + 0.25 * Math.max(0, d - 1) })
    const score = total - (up ? 2 + 0.003 * frames : 0)
    if (score > best.total) best = { path, total: score }
  }
  return best.path
}

/**
 * 道に沿って点数の模様を重ね、録音全体での平均の型を作り、各フレームの模様がその型とどこで重なるかを調べ直す。
 * 1 回目の道が途中で 2 倍や 1/4 の倍率に飛んでいても、多数派の型に合わないので、ここで同じ倍率にそろう。
 */
function likeness(s: Float32Array, frames: number, path: Int16Array): Float32Array {
  const size = TYPE_HIGH - TYPE_LOW + 1
  const type = new Float64Array(size)
  const seen = new Float64Array(size)
  path.forEach((b, f) => {
    if (b < 0) return
    for (let d = Math.max(TYPE_LOW, -b); d <= Math.min(TYPE_HIGH, BINS - 1 - b); d++) {
      type[d - TYPE_LOW]! += s[f * BINS + b + d]!
      seen[d - TYPE_LOW]!++
    }
  })
  // 0.5 秒ぶんも重ねられなかった所は、分からないものとして 0 にする
  for (let i = 0; i < size; i++) type[i] = seen[i]! * HOP > 0.5 ? type[i]! / seen[i]! : 0
  const whole = Math.sqrt(type.reduce((t, v) => t + v * v, 0)) + 1e-9
  const out = new Float32Array(s.length)
  for (let f = 0; f < frames; f++) {
    const at = f * BINS
    let power = 0
    for (let b = 0; b < BINS; b++) power += s[at + b]! ** 2
    // 0.05 は、雑音だけのときの点数の散らばり
    const scale = 2 / whole / Math.sqrt(power + BINS * 0.05 ** 2)
    // 山の幅は 6 刻みほどあるので、どちらも 1 つおきで足りる
    for (let b = 0; b < BINS; b += 2) {
      let dot = 0
      for (let d = Math.max(TYPE_LOW, -b), end = Math.min(TYPE_HIGH, BINS - 1 - b); d <= end; d += 2) dot += type[d - TYPE_LOW]! * s[at + b + d]!
      out[at + b] = dot * scale
    }
    for (let b = 1; b < BINS; b += 2) out[at + b] = (out[at + b - 1]! + out[at + Math.min(b + 1, BINS - 2)]!) / 2
    // 周期の 2〜4 倍で鳴っていてもよいことにして、倍率の判断には響かせない
    for (let b = 0; b < BINS; b++) {
      let vivid = 0
      for (const up of TIMES) if (b + up < BINS) vivid = Math.max(vivid, s[at + b + up]!)
      out[at + b]! += VIVID * vivid
    }
  }
  return out
}

export function track(top: Float32Array, rate: number, step: Step = () => {}): Track {
  const frames = Math.floor(top.length / rate / HOP)
  const channels = channelsOf(top, rate)
  const { both, corr } = salience(channels, rate, frames, step)
  const shift = drift(both, frames)
  let path = firstPath(both, frames, shift)
  step(0.52)
  // 型が道の多数派に落ち着くまで。2 回でほぼ動かなくなる
  for (let round = 0; round < 2; round++) ({ path } = bestPath(likeness(both, frames, path), frames, shift, { silent: UNLIKE, change: 2, reach: 8, strain: d => 0.03 * d }))
  settle(path)
  // 周波数の細かい読みには、偏りの無い自己相関だけを使う。n 倍（n = 1〜4）のうち、いちばんよく鳴っている所で読んで割り戻す
  const raw = Float32Array.from(path, (b, f) => {
    if (b < 0) return 0
    let from = b
    let times = 1
    TIMES.forEach((step, k) => {
      const up = b + step
      if (up < BINS && both[f * BINS + up]! > both[f * BINS + from]!) [from, times] = [up, k + 1]
    })
    const at = (i: number) => corr[f * BINS + i] ?? -1
    let top = from
    for (let i = Math.max(1, from - 3); i <= Math.min(BINS - 2, from + 3); i++) if (at(i) > at(top)) top = i
    const curve = at(top - 1) - 2 * at(top) + at(top + 1)
    return binHz(top + (curve < 0 ? clamp((at(top - 1) - at(top + 1)) / (2 * curve), -0.5, 0.5) : 0), rate) / times
  })
  const hz = raw.map((v, f) => (v ? median(raw.subarray(Math.max(0, f - 2), f + 3).filter(n => n > 0)) : 0))
  bridge(hz)
  step(0.61)
  return { hop: HOP, hz: even(hz), channels }
}

/** 前後 40 ms でならす。端で傾きがゆがまないよう、前と後ろの両方がある組だけを足す */
function even(hz: Float32Array): Float32Array {
  return hz.map((v, i) => {
    let sum = 3 * v
    let weight = 3
    for (const [d, w] of [[1, 2], [2, 1]] as const) {
      const [a, b] = [hz[i - d], hz[i + d]]
      if (!v || !a || !b) continue
      sum += w * (a + b)
      weight += 2 * w
    }
    return sum / weight
  })
}

/**
 * 1.5 秒までの短い間だけ 2 倍や 1/3 などへ飛び、逆の倍率でぴったり戻ってくる所を直す。
 * 回転が一瞬で 2 倍になり、また一瞬で半分に戻ることはないので、読む倍率を取り違えた所と分かる。
 */
function settle(path: Int16Array): void {
  const near = Math.round(0.06 / HOP)
  /** f で飛んでいれば、その幅（刻み） */
  const jump = (f: number) => {
    let a = f - 1
    while (a > f - 1 - near && path[a]! < 0) a--
    return f > 0 && path[f]! >= 0 && path[a]! >= 0 ? path[f]! - path[a]! : 0
  }
  const steps = [2, 3, 4, 3 / 2, 4 / 3].map(r => STEPS * Math.log2(r))
  for (let f = 1; f < path.length; f++) {
    const up = jump(f)
    const step = steps.find(d => Math.abs(Math.abs(up) - d) < 5)
    if (!step) continue
    for (let g = f + 1; g < Math.min(path.length, f + 1.5 / HOP); g++) {
      const back = jump(g)
      if (Math.abs(back) < 15) continue
      if (Math.abs(up + back) < 10) for (let k = f; k < g; k++) if (path[k]! >= 0) path[k]! -= Math.round(Math.sign(up) * step)
      break
    }
  }
}

/** 0.4 秒までの途切れは、前後の回転から補う */
function bridge(hz: Float32Array): void {
  for (let i = 0; i < hz.length; i++) {
    if (hz[i]) continue
    const a = i - 1
    while (i < hz.length && !hz[i]) i++
    const [l, r] = [hz[a], hz[i]]
    if (l && r && (i - a - 1) * HOP <= 0.4) for (let k = a + 1; k < i; k++) hz[k] = l * (r / l) ** ((k - a) / (i - a))
  }
}
