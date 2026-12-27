import { ENGINES, FREQ_MAX, FREQ_MIN, type Analysis, type Clip, type Pulse, type Spectrogram } from '../types.ts'
import { bandpass, clamp, db, deviation, halve, mean, median, powerSpectrum, quantile, trim } from './math.ts'
import { convert, fingerprint, orders, readings, type Reading } from './rhythm.ts'
import { HOP, track, type Step, type Track } from './track.ts'

/** 解析を始められない音。message はそのまま画面に出せる */
export class UnreadableSound extends Error {}

const SHORTEST = 1.5
/** 波の頭がつぶれた標本がこの割合を超えたら、判定を保留する。18% あたりから気筒と回転数を取り違え始める */
const CRUSHED = 0.12
/** 大きいほうの山に、標本のこれだけが集まっていれば、頭がつぶれている。割れていない音では、同じ形がずっと続く合成音で 5%、実車で 0.1% まで（強くこもらせた合成音では、まれに超える）。上げると、割れた実車の見落としが増える */
const HILL = 0.06

export function analyze(clip: Clip, step: Step = () => {}): Analysis {
  const duration = clip.pcm.length / clip.rate
  if (duration < SHORTEST) throw new UnreadableSound(`音が短すぎて測れません（${duration.toFixed(1)} 秒）。5 秒以上の音を使ってください。`)
  const pcm = clip.pcm.map(v => (Number.isFinite(v) ? v : 0))
  let peak = 0
  let hot = 0
  for (const v of pcm) {
    const a = Math.abs(v)
    if (a > peak) peak = a
    if (a > 0.985) hot++
  }
  if (peak < 0.001) throw new UnreadableSound('音が入っていません。マイクの設定か、動画に音声が付いているかを確かめてください。')
  let top = pcm
  let rate = clip.rate
  while (rate > 32000) {
    top = halve(top)
    rate /= 2
  }

  const t = track(top, rate, step)
  const { hz } = t
  const voiced = hz.filter(v => v > 0)
  // 電源のうなりのように高さがまったく揺れない音は、エンジンではない（どんなに安定した実車でも 1% は揺れる）
  const hum = deviation(voiced) < 0.0015 * mean(voiced)
  // 高さの揺れない音は、割れていなくても波の頭が平らに近い
  const crushed = !hum && flattened(pcm, clip.rate, hz) > CRUSHED
  const clipping = crushed ? 'heavy' : hot / pcm.length > 0.0005 ? 'some' : 'none'
  // 合わせて 1.5 秒も追えなければ、エンジンの音とはみなさない
  const found = voiced.length * HOP >= 1.5 && !hum && !crushed
  if (!found) hz.fill(0)
  const steady = calmest(hz)
  // 指紋は 800 周期も重ねれば落ち着く。長い録音を全部重ねても、時間がかかるだけで変わらない
  const enough = Math.min(steady.to, steady.from + Math.ceil(800 / (median(voiced) * HOP)))
  const print = found ? { ...fingerprint(t, rate, steady.from, enough), orders: orders(top, rate, hz) } : undefined
  step(0.68)
  if (print) for (let i = 0; i < hz.length; i++) hz[i]! *= print.trim
  const idle = median(hz.slice(steady.from, steady.to).filter(v => v > 0))
  const peakHz = quantile(hz.filter(v => v > 0), 0.99)
  const all = found ? pivots(hz, idle) : []
  // 頂点のすぐ前後で周期を見失ったか、録音が切れているふかしは、本当の最高回転が分からないので使わない
  const revs = all.filter(({ peak }) => {
    const near = hz.subarray(Math.max(0, peak - 3), peak + 4)
    return near.length === 7 && !near.includes(0)
  })
  const ranked = print ? readings(print, idle, peakHz) : []
  const low = frames(bandpass(top, rate, 30, 800), rate, hz.length)
  const high = frames(bandpass(top, rate, 2000, 8000), rate, hz.length)
  const notes: string[] = []
  if (crushed) notes.push('音割れがひどいので、回転数、気筒、診断、音質の判定を保留しました。マフラーからもっと離れるか、録音の音量を下げて、録り直してください。')
  if (clipping === 'some') notes.push('音割れしています。録音の音量を下げるか、マフラーから離れて録り直すと、音質、高周波、破裂音を正しく測れます。')
  if (peak < 0.02) notes.push('録音の音がとても小さいので、数値が周りの音に左右されています。')
  if (!found && !crushed) notes.push(hum && voiced.length ? '高さがまったく変わらない音です。電源のうなりなど、エンジン以外の音とみなしました。' : 'エンジンの爆発らしい周期を見つけられませんでした。マフラーの近くで、周りの音が少ないときに録ってください。')
  if (found && voiced.length < 0.75 * hz.length) notes.push(`爆発の周期を追えたのは録音の ${Math.round((100 * voiced.length) / hz.length)}% です。追えなかった所はグラフが途切れます。`)
  if (revs.length < all.length) notes.push('回転を上げた所の一部で、頂点の回転を追えませんでした。ふかして戻すまでを、マフラーに近づけて録ると測れることがあります。')
  const pulse: Pulse = {
    hop: HOP,
    hz,
    readings: readAs(ranked),
    steady,
    revs,
    ...swell(t, rate),
    low: low.power,
    high: high.power,
    spike: high.spike,
    bangs: found ? bangs(top, rate, hz, revs) : [],
    clipped: hot / pcm.length,
    notes,
  }
  return { duration, guesses: guess(ranked), ...picture(top, rate, done => step(0.7 + 0.3 * done)), clipping, pulse }
}

/**
 * 波の頭がつぶれた標本の割合。つぶれていなければ 0。
 * 割れていない音では、大きい標本ほど少ない。頭をつぶすと、上限に標本が集まって山ができる。
 * 山は、あとで音量を下げても、低いビットレートの圧縮で平らな頭がさざ波になっても残る。
 */
function flattened(pcm: Float32Array, rate: number, hz: Float32Array): number {
  // 音の無い所で薄まらないよう、周期を追えた所で数える（無ければ全体）。割合を見るだけなので間引く
  const lost = hz.every(v => !v)
  const size = pcm.filter((_, i) => i % 8 === 0 && (lost || hz[Math.floor(i / (HOP * rate))]! > 0)).map(Math.abs)
  // 98 パーセンタイルの 20 分の 1 を 1 段とする。突発音が入っても、段の幅は変わらない
  const unit = quantile(size, 0.98) / 20
  const count = new Float64Array(26)
  for (const v of size) if (v < 26 * unit) count[Math.floor(v / unit)]!++
  let valley = 0
  let hill = 0
  let highest = 0
  let edge = 0
  count.forEach((n, i) => {
    if (n < count[valley]!) valley = i
    // 同じ形の波が続く音では、割れていなくても、もっと小さいほうに山ができる
    if (i < 14) return
    const rise = n - count[valley]!
    hill += rise
    if (rise <= highest) return
    highest = rise
    edge = (valley + i + 1) / 2
  })
  // 谷と頂上の中ほどから上を、つぶれた頭とみなす
  return hill > HILL * size.length ? size.filter(v => v / unit >= edge).length / size.length : 0
}

/** 選択肢ごとの確からしさ。候補の点は対数なので、指数に戻して足す */
function guess(ranked: Reading[]): Analysis['guesses'] {
  if (!ranked.length) return []
  const best = ranked[0]!.score
  const total = ENGINES.map(({ kind }) => ({ kind, p: ranked.filter(r => r.layout.kind === kind).reduce((s, r) => s + Math.exp(r.score - best), 0) }))
  const sum = total.reduce((s, g) => s + g.p, 0)
  return total.map(g => ({ kind: g.kind, p: g.p / sum })).sort((a, b) => b.p - a.p)
}

/** 気筒の選択ごとの読み方。周期が見つからなかった音では、等間隔の並びを仮に置く */
function readAs(ranked: Reading[]): Pulse['readings'] {
  const all = ENGINES.map(({ kind, cylinders }) => [kind, ranked.length ? convert(ranked, kind) : { at: Array.from({ length: cylinders }, (_, j) => j / cylinders), ratio: 1 }])
  return Object.fromEntries(all) as Pulse['readings']
}

/** 回転がいちばん低い所で安定している、いちばん長い区間 */
function calmest(hz: Float32Array): { from: number; to: number } {
  const voiced = hz.filter(v => v > 0)
  if (!voiced.length) return { from: 0, to: hz.length }
  const floor = quantile(voiced, 0.15)
  const step = Math.round(0.2 / HOP)
  const calm = hz.map((v, i) => {
    const w = hz[Math.min(hz.length - 1, i + step)]!
    const u = hz[Math.max(0, i - step)]!
    return v > 0 && v < 1.4 * floor && (!u || !w || Math.abs(Math.log(w / u)) < 0.25) ? 1 : 0
  })
  let best = { from: 0, to: 0 }
  for (let i = 0, from = -1, gap = 0; i <= hz.length; i++) {
    if (calm[i]) {
      if (from < 0) from = i
      gap = 0
    } else if (from >= 0 && (++gap > 6 || i === hz.length)) {
      const to = i - gap + 1
      if (to - from > best.to - best.from) best = { from, to }
      from = -1
    }
  }
  // 安定した所が 0.7 秒も無ければ、全体で見る
  // 端には、ふかし始めや戻り切る前が入り込むので切り落とす
  return (best.to - best.from) * HOP >= 0.7 ? trim(hz, best.from, best.to, Math.round(1 / HOP)) : { from: 0, to: hz.length }
}

/** 回転の山を拾う。前後の谷より 25% 以上高く、安定した所の 1.4 倍を超えるものだけ（アイドリングの波打ちは数えない） */
function pivots(hz: Float32Array, idle: number): Pulse['revs'] {
  const log = Array.from(hz, (v, i) => (v ? Math.log(median(hz.subarray(Math.max(0, i - 2), i + 3).filter(n => n > 0))) : NaN))
  const jump = Math.log(1.25)
  const out: Pulse['revs'] = []
  let valley = -1
  let peak = -1
  log.forEach((v, i) => {
    if (Number.isNaN(v)) return
    if (valley < 0 || (peak < 0 && v <= log[valley]!)) valley = i
    else if (peak < 0 && v > log[valley]! + jump) peak = i
    else if (peak >= 0 && v > log[peak]!) peak = i
    else if (peak >= 0 && v < log[peak]! - jump) {
      out.push({ from: valley, peak, to: i })
      valley = i
      peak = -1
    }
    // 山を過ぎて下がり続けている間は、谷まで回転落ちの終わりを延ばす
    const last = out.at(-1)
    if (last && peak < 0 && valley === i) last.to = i
  })
  if (peak >= 0) out.push({ from: valley, peak, to: log.length - 1 })
  // 頂点から外へたどり、下がり切った底を裾とする。底から 8% 上がり直したら止め、アイドリングの波打ちをふかしに含めない
  const foot = (peak: number, end: number) => {
    const step = Math.sign(end - peak)
    let low = peak
    for (let i = peak; i !== end && !(log[i]! > log[low]! + 0.08); ) {
      i += step
      if (log[i]! < log[low]!) low = i
    }
    // 上がり始めと下がり終わりは、底から 5% 離れる手前の、回転を追えている所
    let edge = low
    for (let i = low; i !== peak && !(log[i]! > log[low]! + 0.05); i -= step) if (!Number.isNaN(log[i])) edge = i
    return edge
  }
  return out.filter(r => log[r.peak]! > Math.log(1.4 * idle)).map(r => ({ from: foot(r.peak, r.from), peak: r.peak, to: foot(r.peak, r.to) }))
}

/** 帯域ごとの包絡と、1.5 kHz までの 3 帯域を大きさをそろえて足したもの */
function swell(t: Track, rate: number): Pick<Pulse, 'envelope' | 'layers' | 'envelopeRate'> {
  const level = 3
  const layers = t.channels.slice(0, 4).map(c => c.levels[level]!)
  const parts = layers.slice(0, 3)
  const means = parts.map(p => p.reduce((s, v) => s + Math.max(0, v), 0) / p.length + 1e-12)
  return { envelope: parts[0]!.map((_, i) => parts.reduce((s, p, k) => s + Math.max(0, p[i]!) / means[k]!, 0) / 3), layers, envelopeRate: rate / 2 ** level }
}

function frames(x: Float32Array, rate: number, count: number): { power: Float32Array; spike: Float32Array } {
  const power = new Float32Array(count)
  const spike = new Float32Array(count)
  for (let f = 0; f < count; f++) {
    const [a, b] = [Math.round(f * HOP * rate), Math.round((f + 1) * HOP * rate)]
    let e2 = 0
    let e4 = 0
    for (let i = a; i < b; i++) {
      const e = x[i]! ** 2
      e2 += e
      e4 += e * e
    }
    power[f] = e2
    spike[f] = e2 > 0 ? ((b - a) * e4) / (e2 * e2) : 3
  }
  return { power, spike }
}

/** 破裂音とみなす、前後の爆発の山に対する大きさ（dB）。全体と、2 kHz 以上の高い音のそれぞれ。実車の普通の爆発は、高い音がここまで飛び抜けない */
const LOUD = 4
const SHARP = 8

/** 回転が落ちていく間（と、その後 0.4 秒）に、前後の爆発より飛び抜けて大きく、高い音まで含む短い音を探す */
function bangs(top: Float32Array, rate: number, hz: Float32Array, revs: Pulse['revs']): Pulse['bangs'] {
  const block = Math.round(0.005 * rate)
  const per = block / rate
  const peaks = (x: Float32Array) =>
    Float32Array.from({ length: Math.floor(x.length / block) }, (_, b) => {
      let m = 0
      for (let i = b * block; i < (b + 1) * block; i++) m = Math.max(m, Math.abs(x[i]!))
      return m
    })
  const body = peaks(bandpass(top, rate, 60, 0))
  const crack = peaks(bandpass(top, rate, 2000, 8000))
  const typical = median(hz.filter(v => v > 0))
  const out: Pulse['bangs'] = []
  revs.forEach((r, n) => {
    const end = Math.min(body.length, Math.round(Math.min(r.to * HOP + 0.4, (revs[n + 1]?.peak ?? Infinity) * HOP) / per))
    for (let i = Math.round((r.peak * HOP) / per); i < end; i++) {
      // 前後 50 ms でいちばん大きい所だけを見る
      if (body.subarray(Math.max(0, i - 10), i + 11).some((v, k) => v > body[i]! || (v === body[i] && Math.max(0, i - 10) + k < i))) continue
      // 回転が上がっている間は、アクセルを開けた音
      const f = Math.round((i * per) / HOP)
      const [before, after] = [hz.subarray(Math.max(0, f - 8), f - 1).findLast(v => v > 0), hz.subarray(f + 2).find(v => v > 0)]
      if (before && after && after > 1.03 * before) continue
      // 前後の短い間（長いと、続けてふかしたときに次の吹け上がりが混ざる）を 1 周期ずつに区切り、それぞれの山を普段の 1 発とする
      const period = Math.max(2, Math.ceil(1 / ((hz[f] || typical) * per)))
      const reach = Math.max(40, 3 * period)
      const usual = (x: Float32Array) => {
        const tops: number[] = []
        for (let k = i - 6 - period; k >= Math.max(0, i - 6 - reach); k -= period) tops.push(Math.max(...x.subarray(k, k + period)))
        for (let k = i + 24; k + period <= Math.min(x.length, i + 24 + reach); k += period) tops.push(Math.max(...x.subarray(k, k + period)))
        return quantile(tops, 0.75)
      }
      const over = 20 * Math.log10(body[i]! / (usual(body) + 1e-9))
      const sharp = 20 * Math.log10(Math.max(...crack.subarray(Math.max(0, i - 3), i + 4)) / (usual(crack) + 1e-9))
      if (over >= LOUD && sharp >= SHARP) out.push({ t: i * per, over })
    }
  })
  return out
}

const ROWS = 160
const rowHz = (row: number) => FREQ_MIN * (FREQ_MAX / FREQ_MIN) ** (row / (ROWS - 1))

/** スペクトログラム、平均スペクトル、4 帯域の比 */
function picture(top: Float32Array, rate: number, step: Step): { spectrogram: Spectrogram; spectrum: Float32Array; bands: Analysis['bands'] } {
  const duration = top.length / rate
  const hop = Math.max(0.02, duration / 1500)
  const cols = Math.max(1, Math.floor(duration / hop))
  // 低い音は長い窓で細かく、高い音は短い窓で 1 発ずつ分かれるように見る
  const sizes = [2048, 1024, 512]
  const spec = sizes.map(n => new Float32Array(n / 2 + 1))
  const level = new Float32Array(cols * ROWS)
  const total = new Float64Array(1025)
  const plan = Array.from({ length: ROWS }, (_, row) => {
    const hz = rowHz(row)
    const [lo, hi] = [rowHz(row - 0.5), rowHz(row + 0.5)]
    // 窓の切り替えは、継ぎ目が見えないよう 1 オクターブかけて混ぜる
    const a = clamp(Math.log2(hz / 150), 0, 1)
    const b = clamp(Math.log2(hz / 700), 0, 1)
    return { lo, hi, mix: [1 - a, a * (1 - b), a * b] }
  })
  const read = (p: ArrayLike<number>, n: number, lo: number, hi: number) => {
    const [a, b] = [(lo * n) / rate, (hi * n) / rate]
    if (b - a < 1) {
      const c = (a + b) / 2
      const i = Math.floor(c)
      return p[i]! + ((p[i + 1] ?? 0) - p[i]!) * (c - i)
    }
    let s = 0
    let k = 0
    for (let i = Math.ceil(a); i <= b; i++, k++) s += p[i]!
    return s / k
  }
  let loudest = 1e-20
  for (let c = 0; c < cols; c++) {
    if (c % 100 === 0) step(c / cols)
    const mid = Math.round((c + 0.5) * hop * rate)
    sizes.forEach((n, k) => {
      powerSpectrum(top, mid - n / 2, n, n, spec[k]!)
      // 窓の長さが違っても、同じ大きさの正弦波が同じ高さになるようにする
      for (let i = 0; i <= n / 2; i++) spec[k]![i]! *= (4 / n) ** 2
    })
    for (let i = 0; i <= 1024; i++) total[i]! += spec[0]![i]!
    plan.forEach(({ lo, hi, mix }, row) => {
      let v = 0
      mix.forEach((m, k) => (v += m > 0 ? m * read(spec[k]!, sizes[k]!, lo, hi) : 0))
      level[c * ROWS + row] = v
      loudest = Math.max(loudest, v)
    })
  }
  const energy = (lo: number, hi: number) => {
    let s = 0
    for (let i = Math.ceil((lo * 2048) / rate); i < (hi * 2048) / rate && i <= 1024; i++) s += total[i]!
    return s
  }
  const four = [energy(20, 120), energy(120, 400), energy(400, 2000), energy(2000, 8000)]
  const sum = four.reduce((a, b) => a + b, 0) || 1
  const curve = Float32Array.from(plan, ({ lo, hi }) => read(total, 2048, lo, hi))
  const highest = Math.max(...curve, 1e-20)
  return {
    spectrogram: { cols, rows: ROWS, hop, level: Uint8Array.from(level, v => clamp(255 * (1 + db(v / loudest) / 75), 0, 255)) },
    spectrum: curve.map(v => db(v / highest)),
    bands: four.map(e => e / sum) as Analysis['bands'],
  }
}
