import type { Analysis, Check, Engine, Grade, Report, Strike } from '../types.ts'
import { clamp, db, deviation, mean, median, quantile, trim } from './math.ts'
import { findStrikes, SLOW } from './strikes.ts'

/** アイドリングとみなす上限 */
const IDLE_MAX = 2000
/** 音割れした標本がこの割合を超えると、破裂音の 1/4 以上がほかの爆発に埋もれる */
const CLIPPED = 0.005

/** 実測値に気筒数とストロークを当てはめ、回転数と健康診断にする。octave は、回転計と合わないときの手動の倍率（2 の octave 乗） */
export function diagnose(a: Analysis, engine: Engine, octave = 0): Report {
  const { pulse } = a
  const { at, ratio } = pulse.readings[engine.kind]
  const cycleHz = pulse.hz.map(v => v * ratio * 2 ** octave)
  const turn = engine.stroke === 4 ? 120 : 60
  const rpm = cycleHz.map(v => v * turn)
  const fire = cycleHz.map(v => v * at.length)
  const spell = idling(rpm, pulse)
  const { from, to } = spell ?? pulse.steady
  const seconds = (f: number) => f * pulse.hop
  const heard = rpm.some(v => v > 0)

  const beat = heard ? findStrikes(pulse.envelope, pulse.layers, pulse.envelopeRate, cycleHz, pulse.hop, at, pulse.steady) : null
  const strikes = beat?.strikes ?? []
  // アクセルを戻した直後は燃料が切られ、正常でも爆発が弱い。失火は、安定した所の 1.4 倍までの回転でだけ数える。
  // ふかしてばかりで安定した所が無ければ、回転の上げ下げと見分けられないので、1 発ごとのむらは調べない
  const level = rpm.slice(from, to).filter(v => v > 0)
  const settled = spell || quantile(level, 0.9) < 1.4 * quantile(level, 0.1) ? 1.4 * median(level) : 0
  // 速すぎて 1 発ずつ分けられない所も、抜けを調べていないので数に入れない
  const fastest = (Math.min(...at.map((p, j) => (at[j + 1] ?? 1) - p)) * turn) / SLOW
  const tame = strikes.filter(s => rpm[Math.min(rpm.length - 1, Math.round(s.t / pulse.hop))]! < Math.min(settled, fastest))
  // 12 発に満たなければ、抜けの割合も間隔のむらも言えない
  const calmStrikes = tame.length < 12 ? [] : tame
  // 1 発ずつの音が重なっている録音では、抜けが 2% に届かなければ、音の揺れと区別できない（健康な実車でも 1.9% まで出た）
  const distinct = beat?.distinct ?? false
  const blurred = !distinct && calmStrikes.filter(s => s.miss).length < 0.02 * calmStrikes.length
  for (const s of strikes) s.miss &&= !blurred && calmStrikes.includes(s)
  const calm = smooth(rpm, from, to)
  const idle = spell && calm.length ? { from: seconds(from), to: seconds(to), rpm: mean(calm), sd: deviation(flutter(calm, pulse.hop)) } : null

  const revs = pulse.revs.map(r => ({ ...r, top: Math.max(...rpm.subarray(Math.max(0, r.peak - 1), r.peak + 2)) }))
  const big = revs.reduce<(typeof revs)[number] | null>((m, r) => (!m || r.top > m.top ? r : m), null)
  const peak = big ? { t: seconds(big.peak), rpm: big.top } : null
  const rise = big && speed(rpm, big.peak, big.from, pulse.hop)
  const fall = big && rpm[big.to]! < 0.8 * big.top ? speed(rpm, big.peak, big.to, pulse.hop) : null
  // どのふかしも半分まで戻る前に録音が終わっていれば、破裂音が無かったとは言えない
  const landed = revs.some(r => rpm[r.to]! < (r.top + rpm[r.from]!) / 2)
  const checks = [
    idleCheck(idle, calm, pulse.hop),
    rhythmCheck(calmStrikes, at.length, beat?.scatter(seconds(from), seconds(to)) ?? null, distinct),
    mechCheck(a, heard),
    revCheck(rise, fall, landed, pulse.clipped > CLIPPED, pulse.bangs),
  ]
  const crushed = a.clipping === 'heavy'

  return {
    engine,
    octave,
    hop: pulse.hop,
    rpm,
    fire,
    idle,
    peak,
    rise,
    fall,
    gaps: (beat?.at ?? []).map((p, j, all) => ((all[j + 1] ?? 1) - p) * (engine.stroke === 4 ? 720 : 360)),
    strikes,
    bangs: pulse.bangs,
    checks: crushed ? checks.map(({ id, name }) => ({ ...none(id, name, '音割れがひどいので保留しました。マフラーから離れて録り直してください。'), grade: 'hold' })) : checks,
    voice: crushed ? { name: '判定保留', note: '音割れすると、もとの音に無い高さの音が増えます。マフラーから離れて録り直してください。' } : voiceOf(a.bands),
    notes: pulse.notes,
  }
}

/** アイドリングを測る区間。無ければ null */
function idling(rpm: Float32Array, { steady, hop }: Analysis['pulse']): { from: number; to: number } | null {
  const calm = rpm.subarray(steady.from, steady.to).every(v => v < IDLE_MAX)
  if (calm && (steady.to - steady.from) * hop >= 1.5) return steady
  // 安定した所が見つからないほど波打っているのかもしれない。IDLE_MAX より下にいちばん長くとどまった所を見る
  let best = { from: 0, to: 0 }
  for (let i = 0, from = 0; i <= rpm.length; i++) {
    if (rpm[i]! > 0 && rpm[i]! < IDLE_MAX) continue
    if (i - from > best.to - best.from) best = { from, to: i }
    from = i + 1
  }
  const spell = trim(rpm, best.from, best.to, Math.round(1 / hop))
  // 軽くふかしただけのこともあるので、同じ周期で上下しているときだけ波打ちとみなす
  return waveOf(flutter(smooth(rpm, spell.from, spell.to), hop), hop) ? spell : calm ? steady : null
}

/** 0.2 秒ほどならして、測定の細かいゆれを除く */
function smooth(rpm: Float32Array, from: number, to: number): number[] {
  const out: number[] = []
  for (let f = from; f < to; f++) {
    const near = rpm.subarray(Math.max(from, f - 4), Math.min(to, f + 5)).filter(v => v > 0)
    if (rpm[f]) out.push(mean(near))
  }
  return out
}

/** 5 秒より遅い変化（暖まるにつれて回転が下がる、など）を除いて、揺れだけを残す */
function flutter(rpm: number[], hop: number): number[] {
  const w = Math.min(rpm.length, Math.round(5 / hop))
  // 短い録音では、遅い変化と揺れを分けられないので、平均との差をそのまま揺れとする
  if (w < rpm.length || w * hop >= 5) {
    return rpm.map((v, i) => {
      const a = clamp(i - (w >> 1), 0, rpm.length - w)
      const mid = (w - 1) / 2
      let sum = 0
      let slope = 0
      for (let k = 0; k < w; k++) {
        sum += rpm[a + k]!
        slope += rpm[a + k]! * (k - mid)
      }
      return v - sum / w - (slope / ((w * (w * w - 1)) / 12)) * (i - a - mid)
    })
  }
  return rpm.map(v => v - mean(rpm))
}

/** 頂点 peak と裾 foot の間で、高さの 10% から 90% までにかかった速さ（rpm/秒） */
function speed(rpm: Float32Array, peak: number, foot: number, hop: number): number | null {
  const step = Math.sign(foot - peak)
  // 途中を追えていなければ、かかった時間も分からない
  let lost = 0
  for (let f = peak; f !== foot; f += step) if (!rpm[f]) lost++
  if (!step || !rpm[peak] || lost > 0.2 * Math.abs(foot - peak)) return null
  // 頂点から外へ向かって初めて越えた所で測る。アイドリングの波打ちには左右されない
  const cross = (q: number) => {
    const level = rpm[foot]! + (rpm[peak]! - rpm[foot]!) * q
    let f = peak
    while (f !== foot && !(rpm[f]! && rpm[f]! <= level)) f += step
    return f
  }
  const frames = Math.max(1, Math.abs(cross(0.1) - cross(0.9)))
  return ((rpm[peak]! - rpm[foot]!) * 0.8) / (frames * hop)
}

/** 折れ線で点数にする */
function scale(v: number, points: [number, number][]): number {
  const i = points.findIndex(([x]) => v <= x)
  if (i === 0) return points[0]![1]
  if (i < 0) return points.at(-1)![1]
  const [[x0, y0], [x1, y1]] = [points[i - 1]!, points[i]!]
  return y0 + ((y1 - y0) * (v - x0)) / (x1 - x0)
}
const gradeOf = (score: number): Exclude<Grade, 'none' | 'hold'> => (score >= 75 ? 'good' : score >= 50 ? 'watch' : 'check')
const round = (v: number) => Math.round(clamp(v, 0, 100))
const n0 = (v: number) => String(Math.round(v)).replace(/\B(?=(\d{3})+$)/g, ',')

function none(id: Check['id'], name: string, comment: string): Check {
  return { id, name, grade: 'none', score: null, facts: [], comment }
}

function idleCheck(idle: Report['idle'], calm: number[], hop: number): Check {
  const name = 'アイドリング安定度'
  if (!idle || idle.to - idle.from < 1.5) return none('idle', name, `アイドリング（${n0(IDLE_MAX)} rpm より低く、ほぼ一定の回転）が 2 秒以上続く録音で測れます。`)
  const cv = (100 * idle.sd) / idle.rpm
  const score = round(scale(cv, [[0, 100], [1, 96], [2.5, 82], [4, 62], [7, 36], [12, 12], [20, 0]]))
  const grade = gradeOf(score)
  const sway = flutter(calm, hop)
  const wave = cv > 2 ? waveOf(sway, hop) : null
  const facts = [
    { label: 'ばらつき', value: `${cv.toFixed(1)}%` },
    { label: '標準偏差', value: `±${n0(idle.sd)} rpm` },
    { label: '揺れの範囲', value: `${n0(Math.max(Math.min(...calm), idle.rpm + Math.min(...sway)))}〜${n0(idle.rpm + Math.max(...sway))} rpm` },
  ]
  if (wave) facts.push({ label: '波打ちの周期', value: `${wave.toFixed(1)} 秒` })
  const comment = {
    good: '回転はほぼ一定です。',
    watch: '回転が少し揺れています。暖機後にもう一度録り、同じなら吸気やアイドル調整の点検候補です。',
    check: wave ? '回転が周期的に上下しています（ハンチング）。二次空気の吸い込み、スロットルまわりの汚れ、燃調のずれでよく出る症状です。' : '回転が大きく揺れています。暖機後に録り直しても同じなら、吸気・燃料・点火の点検をすすめます。',
  }[grade]
  return { id: 'idle', name, grade, score, facts, comment }
}

/** 回転の波の周期（秒）。はっきりした波が無ければ null */
function waveOf(v: number[], hop: number): number | null {
  const m = mean(v)
  const x = v.map(n => n - m)
  const power = x.reduce((s, n) => s + n * n, 0)
  const corr = (lag: number) => {
    let s = 0
    for (let i = 0; i + lag < x.length; i++) s += x[i]! * x[i + lag]!
    return (s / power) * (x.length / (x.length - lag))
  }
  const max = Math.min(Math.round(4 / hop), Math.floor(x.length * 0.6))
  // いちばん手前の、はっきりした山が 1 周期
  for (let lag = Math.round(0.4 / hop); lag < max; lag++) {
    const c = corr(lag)
    if (c > 0.35 && c >= corr(lag - 1) && c >= corr(lag + 1)) return lag * hop
  }
  return null
}

function rhythmCheck(strikes: Strike[], cylinders: number, scatter: number | null, distinct: boolean): Check {
  const name = '爆発リズム均一性'
  const missed = strikes.filter(s => s.miss)
  if (!strikes.length || (scatter === null && !missed.length)) return none('rhythm', name, '爆発を 1 発ずつ聞き分けられるくらい低く（等間隔の 4 気筒なら 2,300 rpm まで）、ほぼ一定の回転が 2 秒以上続く録音で測れます。')
  // 続けて抜けていると、間隔のむらは測れない
  const uneven = 100 * (scatter ?? 0) * cylinders
  // 100 点から、間隔のむらと、抜けの割合（1% につき 5 点）を引く
  const ragged = 100 - scale(uneven, [[0, 100], [2, 95], [4, 84], [7, 64], [12, 36], [20, 10]])
  const lost = Math.min(70, (500 * missed.length) / strikes.length)
  const score = round(100 - ragged - lost)
  const grade = gradeOf(score)
  // 抜けがいつも同じ気筒なら、その気筒だけの問題と読める
  const seats = new Map<number, number>()
  for (const s of missed) seats.set(Math.round(s.angle * 24), (seats.get(Math.round(s.angle * 24)) ?? 0) + 1)
  const same = cylinders > 1 && missed.length >= 3 && Math.max(...seats.values()) >= 0.8 * missed.length
  const silent = [...seats.values()].filter(n => n > (0.6 * strikes.length) / cylinders).length
  const cause = silent
    ? `爆発するはずの ${cylinders} か所のうち ${silent} か所で、ほとんど音がしません。その気筒の点火と燃料の点検をすすめます。気筒の選択が違うときや、左右に分かれたマフラーの片側だけを録ったときも、こうなります。`
    : same
      ? 'いつも同じ位置で抜けているので、点検の候補は、特定の 1 気筒の点火と燃料です。左右に分かれたマフラーの片側だけを録ったときも、こうなります。'
      : '点検の候補は、プラグ、点火コイル、燃料の濃さです。'
  // 音が重なっていると、見つかるのは抜けの一部だけになる
  const doubt = distinct || (missed.length && grade === 'check') ? '' : `1 発ずつの音が重なっているので、${missed.length ? '抜けはもっと多いかもしれません。' : '抜けの有無は分かりません。マフラーに近づけて録ると、分かることがあります。'}`
  const comment = grade !== 'good' && lost > ragged
    ? `${n0(strikes.length)} 発のうち ${missed.length} 発が抜けています（失火の疑い）。${cause}`
    : { good: `${missed.length && distinct ? '抜けはわずかです。' : ''}${scatter === null ? '間隔のばらつきは測れませんでした。' : '爆発の間隔がそろっています。'}`, watch: '爆発の間隔に少しむらがあります。暖機後にもう一度録って比べてください。', check: '爆発の間隔が大きくばらついています。点火や燃料の点検をすすめます。' }[grade]
  return {
    id: 'rhythm',
    name,
    grade,
    score,
    facts: [
      { label: '間隔のばらつき', value: scatter === null ? '—' : `${uneven.toFixed(1)}%` },
      { label: '抜け', value: missed.length || distinct ? `${missed.length} / ${n0(strikes.length)} 発` : '—' },
    ],
    comment: comment + doubt,
    partial: !distinct,
  }
}

function mechCheck(a: Analysis, heard: boolean): Check {
  const name = '高周波メカノイズ'
  if (!heard) return none('mech', name, 'エンジンの音が見つかった録音で測れます。')
  const { low, high, spike, steady, hop } = a.pulse
  // 0.5 秒ごとに求めて中央値をとる。物に触れた音などが一度入っても引きずられない
  const step = Math.round(0.5 / hop)
  const ratios: number[] = []
  const peaks: number[] = []
  for (let f = steady.from; f + step <= steady.to; f += step) {
    const sum = (x: Float32Array) => x.subarray(f, f + step).reduce((s, v) => s + v, 0)
    const h = sum(high)
    ratios.push(db(h / (sum(low) + 1e-20)))
    peaks.push(mean(spike.subarray(f, f + step)))
  }
  if (!ratios.length) return none('mech', name, '一定の回転が続く録音で測れます。')
  const ratio = median(ratios)
  const kurtosis = median(peaks)
  // 短く尖った音がくり返しているぶんは、同じ大きさの風切り音などより重く見る
  const metal = clamp((kurtosis - 6) / 8, 0, 1)
  const score = round(scale(ratio + 3 * metal, [[-30, 100], [-16, 88], [-10, 75], [-5, 50], [0, 25], [6, 0]]))
  const grade = gradeOf(score)
  return {
    id: 'mech',
    name,
    grade,
    score,
    facts: [
      { label: '排気音に対する比', value: `${(Math.round(10 * ratio) / 10 || 0).toFixed(1)} dB` },
      { label: '尖り（尖度）', value: `${kurtosis.toFixed(1)}` },
    ],
    comment:
      grade === 'good'
        ? '2,000 Hz 以上の高い音は、排気音に比べて小さめです。'
        : metal > 0.1
          ? '短く尖った高い音が多く混じっています。点検の候補は、タペットの隙間とカムチェーンの張りです。'
          : '高い音が多めですが、打音らしい尖りは弱く、風や周りの音、マフラーの抜け音の可能性があります。',
  }
}

function revCheck(rise: number | null, fall: number | null, landed: boolean, clipped: boolean, bangs: Report['bangs']): Check {
  const name = '吹け上がりとアフターファイヤー'
  if (!bangs.length && !(rise && landed)) return none('rev', name, 'ふかして戻すまでの回転を、途切れずに追えた録音で測れます。')
  if (!bangs.length && clipped) return none('rev', name, '音割れがひどく、破裂音があっても聞き分けられません。マフラーから離れて録ると測れます。')
  const score = [96, 70, 56, 44, 36, 30][Math.min(5, bangs.length)]!
  const grade = gradeOf(score)
  const facts = [{ label: '破裂音', value: bangs.length ? `${bangs.length} 回（${bangs.slice(0, 3).map(b => b.t.toFixed(1)).join('、')}${bangs.length > 3 ? '…' : ''} 秒）` : '0 回' }]
  if (fall) facts.unshift({ label: '回転落ち', value: `${n0(fall)} rpm/秒` })
  if (rise) facts.unshift({ label: '吹け上がり', value: `${n0(rise)} rpm/秒` })
  return {
    id: 'rev',
    name,
    grade,
    score,
    facts,
    comment: bangs.length ? 'アクセルを戻したときに破裂音（アフターファイヤー）が出ています。排気漏れ、燃調の薄さ、二次空気の導入でよく出ます。社外マフラーでは正常でも出ることがあります。' : 'アクセルを戻したときの破裂音はありません。',
  }
}

/** 4 帯域のよくある配分（実車 21 本の録音の中央あたり）。これより多い帯域を、その音の持ち味とする */
const USUAL_BANDS = [0.45, 0.33, 0.16, 0.02]

function voiceOf(bands: Analysis['bands']): Report['voice'] {
  const [sub, low, mid, high] = bands.map(b => `${Math.round(100 * b)}%`)
  if (bands[3] >= 0.08) return { name: '高音まじり', note: `2,000 Hz 以上が ${high} あります。メカノイズ、吸気音、風の音のほか、抜けのよいマフラーでも多くなります。` }
  const share = bands.slice(0, 3).map((b, i) => b / USUAL_BANDS[i]!)
  const top = share.indexOf(Math.max(...share))
  if (share[top]! < 1.3) return { name: 'バランス型', note: 'どの高さの音も、実車の録音でふつうに見られる割合です。' }
  return [
    { name: '重低音型', note: `120 Hz 以下が ${sub} です。実車の録音でふつうの割合（45%）より、重低音が多い音です。` },
    { name: '中低音型', note: `120〜400 Hz が ${low} です。実車の録音でふつうの割合（33%）より、中低音が多い音です。` },
    { name: 'クリアトーン型', note: `400〜2,000 Hz が ${mid} です。実車の録音でふつうの割合（16%）より、中高音が多い音です。` },
  ][top]!
}
