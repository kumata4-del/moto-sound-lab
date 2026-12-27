import { GRADE_NAME } from './types.ts'
import type { Analysis, Check, Report } from './types.ts'

/** 比べる片方。基準（Before）か、いまの音（After） */
export interface Side {
  analysis: Analysis
  report: Report
}

export interface Row {
  label: string
  /** 項目名のうしろに添える単位。値のほうに付いているときは無い */
  unit?: string
  before: string
  after: string
  /** 差。どちらかが測れていなければ空。気筒の選択違いや音割れで比べてはいけなければ「比較不可」 */
  change: string
  /** 良くなった 1、悪くなった -1、ほぼ同じか、良し悪しのない項目は 0 */
  trend: -1 | 0 | 1
}

export const BANDS = [
  { name: '重低音', range: '20〜120 Hz' },
  { name: '中低音', range: '120〜400 Hz' },
  { name: '中高音', range: '400〜2,000 Hz' },
  { name: '高音', range: '2,000〜8,000 Hz' },
]

/** 4 帯域の割合（%）。判定を保留した録音では null */
export const shares = ({ bands, clipping }: Analysis) => (clipping === 'heavy' ? null : bands.map(v => 100 * v))

/** 気筒・ストローク・倍率の選び方で点数が変わる項目。ほかの 2 項目は、どれを選んでも同じ点数になる */
const CHOSEN: Check['id'][] = ['idle', 'rhythm']
const STOP = '比較不可'
/** 比べてはいけない行にする */
const stop = (row: Pick<Row, 'label' | 'unit' | 'before' | 'after'>): Row => ({ ...row, change: STOP, trend: 0 })

/** 同じふかし方で録り直しただけでも動く幅。これより小さい差は、変わったとは言わない */
const SAME_SCORE = 8
const SAME_SHARE = 5

const count = (v: number) => Math.round(v).toLocaleString('en-US')
/** 点数を決めている根拠。どれも、小さいほど点数が高い */
const PROOF: Record<Check['id'], string[]> = { idle: ['ばらつき'], rhythm: ['間隔のばらつき', '抜け'], mech: ['排気音に対する比', '尖り（尖度）'], rev: ['破裂音'] }

/** 根拠の数値の大きさ。「12 / 119 発」は、録音の長さがちがっても比べられるよう割合にする */
const amount = (value: string) => {
  const [n, all = 1] = value.replaceAll(',', '').split('/').map(parseFloat)
  return n / all
}
/** 見つかった抜けの割合。「—」は 0 */
const missed = (c: Check) => amount(c.facts.find(f => f.label === '抜け')?.value ?? '0') || 0

const signed = (v: number) => (Math.round(v) ? `${v > 0 ? '+' : '−'}${count(Math.abs(v))}` : '±0')

function measure(label: string, unit: string, step: number, before: number | null | undefined, after: number | null | undefined): Row {
  const round = (v: number) => Math.round(v / step) * step
  const show = (v: number | null | undefined) => (v == null ? '—' : count(round(v)))
  return { label, unit, before: show(before), after: show(after), change: before == null || after == null ? '' : signed(round(after) - round(before)), trend: 0 }
}

function health(before: Check, after: Check): Row {
  const show = (c: Check) => (c.score === null ? GRADE_NAME[c.grade] : `${c.score} ${GRADE_NAME[c.grade]}`)
  const row = { label: after.name, before: show(before), after: show(after) }
  if (before.score === null || after.score === null) return { ...row, change: '', trend: 0 }
  const diff = after.score - before.score
  const trend = Math.abs(diff) < SAME_SCORE ? 0 : diff > 0 ? 1 : -1
  // 片方だけ抜けを聞き取りきれていなければ、録った場所や距離が違う。そちらの点数が高くても、良いとは言えない
  const [better, worse] = diff > 0 ? [after, before] : [before, after]
  if (trend && better.partial && !worse.partial && missed(better) < missed(worse)) return { ...row, change: '', trend: 0 }
  return { ...row, change: signed(diff), trend }
}

/** 基準といまの差。数値の表と、目立つ変化だけを拾った文。warning は、比べてはいけない行があるときの理由 */
export function compare(before: Side, after: Side): { warning: string; speed: Row[]; checks: Row[]; bands: Row[]; summary: string[] } {
  const [b, a] = [before.report, after.report]
  const speed = [
    measure('アイドリング', 'rpm', 10, b.idle?.rpm, a.idle?.rpm),
    measure('最高回転', 'rpm', 10, b.peak?.rpm, a.peak?.rpm),
    measure('吹け上がり', 'rpm/秒', 100, b.rise, a.rise),
    measure('回転落ち', 'rpm/秒', 100, b.fall, a.fall),
  ]
  const [old, fresh] = [shares(before.analysis), shares(after.analysis)]
  const bands = BANDS.map(({ name }, i) => measure(name, '%', 1, old?.[i], fresh?.[i]))
  if (!old || !fresh) {
    const sides = [old ? '' : 'Before', fresh ? '' : 'After'].filter(Boolean).join(' と ')
    const warning = `${sides} の録音は音割れがひどく、判定を保留したので比べられません。マフラーから離れて録り直した音で比べてください。`
    return { warning, speed: speed.map(stop), checks: a.checks.map((c, i) => stop(health(b.checks[i], c))), bands: bands.map(stop), summary: [] }
  }

  // 爆発を聞き取れなかった録音の気筒は仮に置いたもので、選び直しても比べられない
  const heard = before.analysis.guesses.length && after.analysis.guesses.length
  const differ = [b.engine.kind !== a.engine.kind && '気筒', b.engine.stroke !== a.engine.stroke && 'ストローク', b.octave !== a.octave && '回転計に合わせた倍率'].filter(Boolean)
  const warning = heard && differ.length ? `Before と After で${differ.join('、')}の選択が違うので、回転数、アイドリング安定度、爆発リズム均一性は比べられません。計器の Before と After を切り替えると、それぞれの選択を直せます。` : ''
  // 点数を並べるだけでも良し悪しに見えるので、点数ごと伏せる
  const checks = a.checks.map((c, i) => (warning && CHOSEN.includes(c.id) ? stop({ label: c.name, before: '—', after: '—' }) : health(b.checks[i], c)))

  const summary = checks.flatMap((row, i) => {
    if (row.change === STOP) return []
    const [was, is] = [b.checks[i], a.checks[i]]
    if (!row.change && was.score !== is.score) {
      const [side, why] = was.score === null || is.score === null
        ? [was.score === null ? 'Before' : 'After', '測れていない']
        : [was.score > is.score ? 'Before' : 'After', '抜けを聞き取りきれていない']
      return `${row.label}は、${side} の録音で${why}ので比べられません。`
    }
    if (!row.trend) return []
    // 点数と同じ向きに動いた数値だけを、理由として添える
    const proof = PROOF[is.id].flatMap(label => {
      // 数値と単位の間で行を分けない
      const [from, to] = [was, is].map(c => c.facts.find(f => f.label === label)!.value.split('（')[0].replaceAll(' ', '\u00a0'))
      return Math.sign(amount(from) - amount(to)) === row.trend ? `${label} ${from} → ${to}` : []
    })
    const hazy = was.partial && is.partial && missed(was) !== missed(is) ? 'どちらの録音も抜けを聞き取りきれていないので、録った場所と位置が同じときだけの目安です。' : ''
    return `${row.label}の点数が ${was.score} から ${is.score} に${row.trend > 0 ? '上がりました' : '下がりました'}${proof.length ? `（${proof.join('、')}）` : ''}。${hazy}`
  })
  const moves = fresh.map((v, i) => v - old[i])
  const top = moves.reduce((m, v, i) => (Math.abs(v) > Math.abs(moves[m]) ? i : m), 0)
  if (Math.abs(moves[top]) >= SAME_SHARE) summary.push(`${BANDS[top].name}（${BANDS[top].range}）の割合が ${bands[top].before}% から ${bands[top].after}% に${moves[top] > 0 ? '増え' : '減り'}ました。割合は、ふかす回数や高さでも変わります。`)
  if (!summary.length && !warning) summary.push(checks.every(row => row.change) ? '4 項目も音質も、基準とほぼ同じです。' : '測れた項目も音質も、基準とほぼ同じです。')

  return { warning, speed: warning ? speed.map(stop) : speed, checks, bands, summary }
}

/** いちばん大きいふかしの上がりぎわで時刻をそろえた、重ね描き用の 2 本の曲線。どちらかにふかしが無ければ、頭でそろえる */
export function lineUp(before: Side, after: Side): { before: Float32Array; after: Float32Array; hop: number; duration: number } {
  // 上がり始めの時刻は、アイドリングの波打ちと見分けにくい。高さの 1/4 を越えた所なら、はっきり決まる
  const start = ({ analysis: { pulse }, report: { rpm, peak } }: Side) => {
    const rev = pulse.revs.find(r => r.peak * pulse.hop === peak?.t)
    if (!rev) return null
    let i = rev.peak
    while (i > rev.from && !(rpm[i] && rpm[i] < rpm[rev.from] + (rpm[rev.peak] - rpm[rev.from]) / 4)) i--
    return i
  }
  const [from, to] = [start(before), start(after)]
  const lag = from === null || to === null ? 0 : to - from
  const pad = (rpm: Float32Array, frames: number) => {
    const out = new Float32Array(rpm.length + Math.max(0, frames))
    out.set(rpm, Math.max(0, frames))
    return out
  }
  const curves = { before: pad(before.report.rpm, lag), after: pad(after.report.rpm, -lag) }
  const { hop } = after.report
  return { ...curves, hop, duration: Math.max(curves.before.length, curves.after.length) * hop }
}
