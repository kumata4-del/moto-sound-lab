import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyze, UnreadableSound } from '../src/dsp/analyze.ts'
import { diagnose } from '../src/dsp/diagnose.ts'
import { DEMOS, type DemoId } from '../src/synth/demos.ts'
import { synthesize, type EngineSpec } from '../src/synth/engine.ts'
import { ENGINES, type Analysis, type Engine, type EngineKind, type Report } from '../src/types.ts'
import { compare, lineUp } from '../src/compare.ts'

const RATE = 44100

/** 波形だけを解析器に渡し、いちばん確からしい気筒で読む。正解（truth）は突き合わせにだけ使う */
function measure(spec: EngineSpec, engine?: Engine) {
  const { pcm, rate, truth } = synthesize(spec)
  const analysis = analyze({ name: '', rate, pcm })
  return { analysis, truth, report: diagnose(analysis, engine ?? { kind: analysis.guesses[0].kind, stroke: 4 }) }
}
const demos = Object.fromEntries(DEMOS.map(d => [d.id, measure(d.spec)])) as Record<DemoId, ReturnType<typeof measure>>
const check = (r: Report, id: string) => r.checks.find(c => c.id === id)!
const near = (actual: number, expected: number, share: number, what: string) =>
  assert.ok(Math.abs(actual / expected - 1) < share, `${what}: ${actual.toFixed(1)}（正しくは ${expected.toFixed(1)}）`)

const EXPECT: Record<DemoId, { kind: EngineKind; idle: number }> = {
  single: { kind: 'single', idle: 1250 },
  vtwin: { kind: 'vtwin', idle: 1350 },
  four: { kind: 'four', idle: 1300 },
  uneven: { kind: 'single', idle: 1250 },
  noisy: { kind: 'four', idle: 1200 },
}

for (const { id, name } of DEMOS) {
  test(`デモ「${name}」: 気筒と回転数`, () => {
    const { analysis, report, truth } = demos[id]
    assert.equal(analysis.guesses[0].kind, EXPECT[id].kind)
    near(analysis.guesses.reduce((s, g) => s + g.p, 0), 1, 1e-6, '確からしさの合計')
    near(report.idle!.rpm, EXPECT[id].idle, 0.015, 'アイドリング')
    near(report.peak!.rpm, Math.max(...truth.rpm), 0.015, '最高回転')
    // 曲線の全体で、正解とのずれの中央値と、大きく外れた割合を見る
    const errors = [...report.rpm].flatMap((v, i) => {
      const t = truth.rpm[Math.round((i * report.hop) / truth.hop)]
      return v && t ? [Math.abs(v / t - 1)] : []
    }).sort((a, b) => a - b)
    assert.ok(errors.length > 0.95 * report.rpm.length, `追えた割合 ${errors.length}/${report.rpm.length}`)
    assert.ok(errors[errors.length >> 1] < 0.015, `ずれの中央値 ${errors[errors.length >> 1]}`)
    assert.ok(errors.filter(e => e > 0.08).length < 0.02 * errors.length, `8% を超えて外れた点 ${errors.filter(e => e > 0.08).length}/${errors.length}`)
    // 曲線がぎざぎざしない。隣り合う 3 点の折れ曲がりの大きさ
    const bends = [...report.rpm.keys()].slice(2).filter(i => report.rpm[i] && report.rpm[i - 1] && report.rpm[i - 2]).map(i => (report.rpm[i] - 2 * report.rpm[i - 1] + report.rpm[i - 2]) / report.rpm[i - 1])
    assert.ok(Math.hypot(...bends) / Math.sqrt(bends.length) < 0.01, `折れ曲がり ${Math.hypot(...bends) / Math.sqrt(bends.length)}`)
    // 爆発の数
    near(report.strikes.length, truth.fires.length, 0.015, '爆発の数')
    // 爆発周波数 = rpm / 60 × 気筒数 / 2
    const cylinders = { single: 1, twin: 2, vtwin: 2, triple: 3, four: 4 }[report.engine.kind]
    near(report.fire[50], (report.rpm[50] / 60) * (cylinders / 2), 1e-4, '爆発周波数')
  })
}

test('健康な 3 台は、4 項目とも良好', () => {
  for (const id of ['single', 'vtwin', 'four'] as const) for (const c of demos[id].report.checks) assert.equal(c.grade, 'good', `${id} ${c.name} ${c.score}`)
})

test('270°クランクは 270° と 450° の間隔が出る', () => {
  const [a, b] = demos.vtwin.report.gaps
  assert.ok(Math.abs(a - 270) < 4 && Math.abs(b - 450) < 4, `${a} ${b}`)
})

test('1 発ずつ分けられない速い回転だけの録音では、間隔を測ったことにしない', () => {
  const { report } = measure({ angles: [0, 180, 360, 540], idle: 5000, peak: 9000, seconds: 5, hunting: { depth: 0.03, hz: 0.5 }, revs: [] }, { kind: 'four', stroke: 4 })
  assert.ok(report.strikes.length > 600, `${report.strikes.length} 発`)
  assert.deepEqual(report.gaps, [])
  assert.equal(check(report, 'rhythm').grade, 'none')
})

test('アイドリングの波打ち（ハンチング）を、周期まで見つける', () => {
  const idle = check(demos.uneven.report, 'idle')
  assert.equal(idle.grade, 'check')
  const wave = Number(idle.facts.find(f => f.label === '波打ちの周期')!.value.split(' ')[0])
  near(wave, 1 / 0.65, 0.1, '波打ちの周期')
  assert.ok(check(demos.single.report, 'idle').score! > idle.score! + 40)
})

test('失火をすべて見つけ、健康な音では 1 つも数えない', () => {
  const { report, truth } = demos.uneven
  const found = report.strikes.filter(s => s.miss).map(s => s.t)
  // 録音の端の 0.25 秒は、前後と比べられないので数えない
  const real = truth.fires.filter(f => f.miss && f.t > 0.25).map(f => f.t)
  assert.equal(found.length, real.length)
  // 鳴らなかった爆発の時刻は前後から推し量るので、1 サイクルの半分（0.048 秒）までのずれを許す
  for (const t of real) assert.ok(found.some(x => Math.abs(x - t) < 0.048), `${t.toFixed(2)} 秒の失火`)
  assert.notEqual(check(report, 'rhythm').grade, 'good')
  assert.match(check(report, 'rhythm').comment, new RegExp(`${real.length} 発が抜けて`))
  for (const id of ['single', 'vtwin', 'four', 'noisy'] as const) assert.equal(demos[id].report.strikes.filter(s => s.miss).length, 0, id)
})

test('ずっと鳴らない気筒があれば、その静けさを普段とみなさずに抜けと数える', () => {
  // 4 発に 1 発の失火は、いつも同じ気筒になる
  const { report, truth } = measure({ angles: [0, 180, 360, 540], idle: 1200, peak: 8000, seconds: 8, misfire: [4, 4], revs: [] })
  near(report.strikes.filter(s => s.miss).length, truth.fires.filter(f => f.miss).length, 0.1, '抜けの数')
  assert.equal(check(report, 'rhythm').grade, 'check')
  assert.match(check(report, 'rhythm').comment, /4 か所のうち 1 か所/)
})

test('管の響きが残る速めのアイドリングでも、失火を見落とさない', () => {
  const { report, truth } = measure({ angles: [0, 180, 360, 540], idle: 1750, peak: 10000, seconds: 8, misfire: [8, 11], revs: [{ at: 5.5, rpm: 7000, hold: 0.1 }] }, { kind: 'four', stroke: 4 })
  // ふかす前までで比べる
  near(report.strikes.filter(s => s.miss && s.t < 5.2).length, truth.fires.filter(f => f.miss && f.t < 5.2).length, 0.1, '抜けの数')
  assert.notEqual(check(report, 'rhythm').grade, 'good')
})

test('ふかしてばかりの録音では、回転の上げ下げを爆発のむらと取り違えない', () => {
  const { report } = measure({ angles: [0, 180, 360, 540], idle: 1200, peak: 6000, seconds: 3.6, revs: [0, 1, 2, 3].map(i => ({ at: 0.9 * i, rpm: 2500, hold: 0.15 })) }, { kind: 'four', stroke: 4 })
  assert.ok(report.strikes.length > 150, `${report.strikes.length} 発`)
  assert.equal(check(report, 'rhythm').grade, 'none')
  assert.equal(report.strikes.filter(s => s.miss).length, 0)
})

test('大きく波打つアイドリングでも、ふかしと混ぜずに測る', () => {
  const { report } = measure({ angles: [0, 180, 360, 540], idle: 1250, peak: 9000, seconds: 13, hunting: { depth: 0.25, hz: 0.6 }, revs: [{ at: 9, rpm: 6000, hold: 0.2 }] })
  near(report.idle!.rpm, 1250, 0.03, 'アイドリング')
  assert.equal(check(report, 'idle').grade, 'check')
  assert.match(check(report, 'idle').comment, /ハンチング/)
})

test('高周波の打音を見つける', () => {
  const mech = check(demos.noisy.report, 'mech')
  assert.equal(mech.grade, 'check')
  assert.ok(check(demos.four.report, 'mech').score! > mech.score! + 40)
})

test('アフターファイヤーを、数も時刻も見つける', () => {
  const { report, truth } = demos.noisy
  assert.equal(report.bangs.length, truth.bangs.length)
  truth.bangs.forEach((t, i) => assert.ok(Math.abs(report.bangs[i].t - t) < 0.03, `${t} ${report.bangs[i].t}`))
  assert.notEqual(check(report, 'rev').grade, 'good')
  for (const id of ['single', 'vtwin', 'four', 'uneven'] as const) assert.equal(demos[id].report.bangs.length, 0, id)
})

test('続けてふかしたときの、アクセルを開けた音を破裂音と数えない', () => {
  const { report } = measure({ angles: [0], idle: 1250, peak: 5400, seconds: 10, revs: [0, 1, 2, 3].map(i => ({ at: 4 + 0.8 * i, rpm: 4200 - 400 * i, hold: 0.05 })) })
  assert.equal(report.bangs.length, 0)
  assert.equal(check(report, 'rev').grade, 'good')
})

test('続けてふかしても、1 回目の戻しの破裂音を見落とさない', () => {
  // afterfire は最後に戻した時からの秒数。1.2 秒前の、1 回目の戻しに置く
  const { report, truth } = measure({ angles: [0, 240, 480], idle: 1200, peak: 9000, seconds: 8, revs: [3, 4.2].map(at => ({ at, rpm: 6300, hold: 0.1 })), afterfire: [-1.05, -0.9, -0.7] }, { kind: 'triple', stroke: 4 })
  assert.equal(report.bangs.length, truth.bangs.length)
  truth.bangs.forEach((t, i) => assert.ok(Math.abs(report.bangs[i].t - t) < 0.03, `${t} ${report.bangs[i].t}`))
})

test('音質の 4 帯域は合計 100%。打音の多い音は高音の割合が増える', () => {
  for (const { analysis } of Object.values(demos)) near(analysis.bands.reduce((a, b) => a + b, 0), 1, 1e-6, '合計')
  assert.ok(demos.noisy.analysis.bands[3] > 5 * demos.four.analysis.bands[3])
})

test('180°クランクと 3 気筒も見分ける', () => {
  assert.equal(measure({ angles: [0, 180], idle: 1300, peak: 7500, seed: 5 }).analysis.guesses[0].kind, 'twin')
  const triple = measure({ angles: [0, 240, 480], idle: 1200, peak: 8500, seed: 6 })
  assert.equal(triple.analysis.guesses[0].kind, 'triple')
  near(triple.report.idle!.rpm, 1200, 0.015, '3 気筒のアイドリング')
})

test('等間隔でない 4 気筒と 3 気筒も、正しい回転数で読む', () => {
  const uneven = [
    { angles: [0, 270, 450, 540], kind: 'four', what: 'クロスプレーン' },
    { angles: [0, 180, 450], kind: 'triple', what: 'T プレーンの 3 気筒' },
  ] as const
  for (const { angles, kind, what } of uneven) {
    const { report } = measure({ angles: [...angles], idle: 1100, peak: 9000, seconds: 8, revs: [{ at: 5, rpm: 6000, hold: 0.1 }] }, { kind, stroke: 4 })
    near(report.idle!.rpm, 1100, 0.015, what)
    assert.equal(check(report, 'rhythm').grade, 'good', what)
  }
})

const read = (a: Analysis, kind: EngineKind, stroke: 2 | 4 = 4, octave = 0) => diagnose(a, { kind, stroke }, octave)
const peakOf = (r: Report) => Math.max(...r.rpm)

test('ふかしの無い、アイドリングだけの録音でも、4 気筒の回転数を 4 倍に読まない', () => {
  const { analysis, report } = measure({ angles: [0, 180, 360, 540], idle: 1300, peak: 6000, seconds: 8, revs: [], seed: 8 })
  assert.equal(analysis.guesses[0].kind, 'four')
  near(report.idle!.rpm, 1300, 0.02, 'アイドリング')
  assert.equal(report.peak, null)
})

test('気筒とストロークを選び直すと、rpm = 爆発周波数 × 120 ÷ 気筒数 のまま換算される', () => {
  const { analysis } = demos.four
  const four = read(analysis, 'four')
  near(peakOf(read(analysis, 'twin')), 2 * peakOf(four), 1e-4, '2 気筒')
  near(peakOf(read(analysis, 'triple')), (4 / 3) * peakOf(four), 1e-4, '3 気筒')
  near(peakOf(read(analysis, 'single')), 4 * peakOf(four), 1e-4, '単気筒')
  near(read(analysis, 'twin').fire[50], four.fire[50], 1e-4, '爆発周波数は変わらない')
  near(peakOf(read(analysis, 'four', 2)), peakOf(four) / 2, 1e-4, '2 スト')
  near(peakOf(read(analysis, 'four', 4, -1)), peakOf(four) / 2, 1e-4, '回転計との手動合わせ')
  assert.equal(read(analysis, 'four', 2).gaps.reduce((a, b) => a + b).toFixed(1), '360.0')
})

test('どの気筒と倍率を選んでも、印と数値と文が食い違わない', () => {
  for (const { analysis } of [demos.uneven, demos.noisy]) for (const { kind } of ENGINES) for (const octave of [-1, 0, 1]) {
    const r = diagnose(analysis, { kind, stroke: 4 }, octave)
    const what = `${kind} ${octave}`
    const misses = r.strikes.filter(s => s.miss).length
    const rhythm = check(r, 'rhythm')
    if (rhythm.grade === 'none') assert.equal(misses, 0, what)
    else {
      const count = rhythm.facts[1].value.split(' / ')[0]
      assert.equal(count === '—' ? '0' : count, String(misses), what)
      assert.equal(count === '—', rhythm.comment.includes('抜けの有無は分かりません'), what)
      if (rhythm.facts[0].value === '—') assert.doesNotMatch(rhythm.comment, /間隔が|間隔に/, what)
    }
    assert.equal(check(r, 'rev').facts.at(-1)?.value.split(' ')[0] ?? '0', String(r.bangs.length), what)
    assert.ok(r.strikes.every(s => s.t < analysis.duration), what)
    assert.doesNotMatch(JSON.stringify(r.checks), /NaN|Infinity|undefined|-0\.0/, what)
  }
})

test('1 発ずつの音が雑音に埋もれた録音では、抜けが無かったとは言わない', () => {
  const { pcm, rate, truth } = synthesize({ angles: [0, 180, 360, 540], idle: 1400, peak: 9000, seconds: 8, revs: [], misfire: [20, 30] })
  const level = Math.sqrt(pcm.reduce((s, v) => s + v * v, 0) / pcm.length)
  // share は、爆発の音に対する雑音の大きさ
  const read = (share: number) => {
    let seed = 1
    const noisy = pcm.map(v => v + Math.sqrt(12) * share * level * ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5))
    return check(diagnose(analyze({ name: '', rate, pcm: noisy }), { kind: 'four', stroke: 4 }), 'rhythm')
  }
  near(parseInt(read(0.25).facts[1].value), truth.fires.filter(f => f.miss).length, 0.15, '抜けの数')
  const buried = read(1)
  assert.equal(buried.facts[1].value, '—')
  assert.match(buried.comment, /抜けの有無は分かりません/)
  // 一部だけ見つかったときは、わずかだとは言わない
  const partly = read(0.7)
  assert.match(partly.facts[1].value, /^\d+ \/ 373 発$/)
  assert.match(partly.comment, /抜けはもっと多いかもしれません/)
  assert.doesNotMatch(partly.comment, /わずか/)
})

test('ふかしの途中で録音が切れたら、最高回転を言い張らない', () => {
  const { report } = measure({ angles: [0, 180, 360, 540], idle: 1300, peak: 9000, seconds: 7.6, revs: [{ at: 7, rpm: 9000, hold: 3 }] })
  assert.equal(report.peak, null)
  assert.equal(check(report, 'rev').grade, 'none')
  assert.ok(report.notes.some(n => n.includes('頂点')), report.notes.join())
  near(report.idle!.rpm, 1300, 0.02, 'アイドリング')
})

test('アクセルを戻した直後に録音が切れたら、破裂音が無かったとは言わない', () => {
  // 頂点は 7.38 秒
  const { report } = measure({ angles: [0, 180, 360, 540], idle: 1300, peak: 9000, seconds: 7.63, revs: [{ at: 7, rpm: 6000, hold: 0.05 }] })
  near(report.peak!.rpm, 6050, 0.02, '最高回転')
  assert.equal(check(report, 'rev').grade, 'none')
})

test('吹け上がりの途中を追えなくても、見つけた破裂音は点数にする', () => {
  const { analysis, report } = demos.noisy
  const hz = analysis.pulse.hz.slice()
  for (const r of analysis.pulse.revs) hz.fill(0, r.from + 1, r.peak - 3)
  const broken = diagnose({ ...analysis, pulse: { ...analysis.pulse, hz } }, report.engine)
  assert.equal(broken.rise, null)
  assert.equal(check(broken, 'rev').score, check(report, 'rev').score)
  assert.equal(check(broken, 'rev').facts.at(-1)!.value, check(report, 'rev').facts.at(-1)!.value)
})

test('音割れがひどい録音では、破裂音が無かったとは言わない', () => {
  const { pcm, rate, truth } = synthesize({ angles: [0], idle: 1200, peak: 5500, seconds: 8, revs: [{ at: 3, rpm: 4500, hold: 0.1 }], afterfire: [0.3, 0.6] })
  const rev = (gain: number) => check(diagnose(analyze({ name: '', rate, pcm: pcm.map(v => Math.max(-1, Math.min(1, gain * v))) }), { kind: 'single', stroke: 4 }), 'rev')
  assert.match(rev(1).facts[2].value, new RegExp(`^${truth.bangs.length} 回`))
  assert.equal(rev(12).grade, 'none')
  assert.match(rev(12).comment, /音割れ/)
})

test('短すぎる音と無音は、理由を付けて断る', () => {
  const sound = (seconds: number, f: (i: number) => number) => ({ name: '', rate: RATE, pcm: Float32Array.from({ length: seconds * RATE }, (_, i) => f(i)) })
  assert.throws(() => analyze(sound(0, () => 0)), UnreadableSound)
  assert.throws(() => analyze(sound(1, i => Math.sin(i / 50))), /短すぎて/)
  assert.throws(() => analyze(sound(6, () => 0)), /音が入っていません/)
})

test('雑音や電源のうなりは、エンジンと言い張らない', () => {
  let seed = 1
  const noise = () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5) * 0.4
  const sound = (f: (i: number) => number) => analyze({ name: '', rate: RATE, pcm: Float32Array.from({ length: 6 * RATE }, (_, i) => f(i)) })
  for (const [what, a] of [['雑音', sound(noise)], ['うなり', sound(i => 0.3 * Math.sin((2 * Math.PI * 100 * i) / RATE) + 0.1 * Math.sin((2 * Math.PI * 200 * i) / RATE))]] as const) {
    assert.equal(a.guesses.length, 0, what)
    assert.ok(a.pulse.notes.length, what)
    const r = read(a, 'single')
    assert.equal(peakOf(r), 0, what)
    assert.equal(r.strikes.length, 0, what)
    assert.ok(r.checks.every(c => c.grade === 'none'), what)
  }
})

test('壊れた標本（NaN）、音割れ、低い標本化周波数でも落ちない', () => {
  const { pcm, rate } = synthesize({ angles: [0], idle: 1250, peak: 4800, seed: 3, seconds: 8 })
  const torn = pcm.slice()
  torn.fill(NaN, 1000, 1200)
  assert.equal(analyze({ name: '', rate, pcm: torn }).guesses[0].kind, 'single')
  const clipped = pcm.map(v => Math.max(-1, Math.min(1, v * 8)))
  assert.match(analyze({ name: '', rate, pcm: clipped }).pulse.notes.join(), /音割れ/)
  const slow = pcm.filter((_, i) => i % 4 === 0)
  near(read(analyze({ name: '', rate: rate / 4, pcm: slow }), 'single').idle!.rpm, 1250, 0.02, '11 kHz')
})

test('Before / After: 悪化と改善、音質の変化を言葉にする', () => {
  const side = (id: DemoId) => ({ analysis: demos[id].analysis, report: demos[id].report })
  const worse = compare(side('single'), side('uneven'))
  assert.equal(worse.checks[0].trend, -1)
  assert.match(worse.summary.join(), /アイドリング安定度の点数が \d+ から \d+ に下がりました（ばらつき /)
  // 点数と同じ向きに動いた数値だけを理由に挙げる
  assert.match(worse.summary.join(), /爆発リズム均一性の点数が \d+ から \d+ に下がりました（.*抜け 0\s\/\s\d+\s発 → 12\s\/\s\d+\s発）/)
  assert.equal(compare(side('uneven'), side('single')).checks[0].trend, 1)
  const noisier = compare(side('four'), side('noisy'))
  assert.equal(noisier.checks[2].trend, -1)
  assert.match(noisier.bands[3].change, /^\+\d+$/)
  assert.match(noisier.summary.join(), /割合が \d+% から \d+% に(増え|減り)ました。割合は、ふかす回数や高さでも変わります。/)
  assert.match(noisier.summary.join(), /アフターファイヤーの点数が \d+ から \d+ に下がりました（破裂音 0\s回 → 3\s回）/)
  assert.equal(noisier.speed[0].before, '1,300')
  const same = compare(side('four'), side('four'))
  assert.deepEqual(same.summary, ['4 項目も音質も、基準とほぼ同じです。'])
  assert.ok([...same.speed, ...same.checks, ...same.bands].every(r => r.trend === 0 && r.change === '±0'))
  assert.match(compare(side('single'), side('four')).summary[0], /気筒/)
})

/** 爆発リズムの点数と抜けだけを差し替えた、比べる片方 */
const rhythmOf = (score: number, missed: string, partial = missed === '—') => {
  const { analysis, report } = demos.uneven
  return { analysis, report: { ...report, checks: report.checks.map(c => (c.id === 'rhythm' ? { ...c, score, partial, facts: [{ label: '間隔のばらつき', value: '1.1%' }, { label: '抜け', value: missed }] } : c)) } }
}

test('長さの違う録音では、抜けを数でなく割合で比べる', () => {
  assert.match(compare(rhythmOf(48, '21 / 1,209 発'), rhythmOf(28, '12 / 73 発')).summary[0], /下がりました（抜け 21\s\/\s1,209\s発 → 12\s\/\s73\s発）/)
  // 理由に挙げられる数値が無ければ、空のかっこを出さない
  assert.match(compare(rhythmOf(48, '12 / 73 発'), rhythmOf(28, '12 / 73 発')).summary[0], /下がりました。$/)
})

test('片方だけ抜けを聞き取りきれていない録音で、そちらが良く見えても、改善とも悪化とも言わない', () => {
  const better = compare(rhythmOf(47, '12 / 119 発'), rhythmOf(93, '—'))
  assert.deepEqual([better.checks[1].change, better.checks[1].trend], ['', 0])
  assert.match(better.summary[0], /^爆発リズム均一性は、After の録音で抜けを聞き取りきれていないので比べられません。$/)
  assert.match(compare(rhythmOf(93, '—'), rhythmOf(47, '12 / 119 発')).summary[0], /Before の録音で抜けを聞き取りきれていない/)
  assert.equal(compare(rhythmOf(53, '14 / 158 発'), rhythmOf(76, '6 / 155 発', true)).checks[1].change, '')
  // 聞き取りきれていないほうが悪ければ、本当はもっと悪いだけなので、そう言える
  assert.equal(compare(rhythmOf(95, '0 / 119 発'), rhythmOf(53, '14 / 158 発', true)).checks[1].trend, -1)
  // どちらも聞き取りきれていなければ、同じ場所で録ったとみて比べ、その条件を添える
  const both = compare(rhythmOf(47, '12 / 119 発', true), rhythmOf(93, '—'))
  assert.equal(both.checks[1].trend, 1)
  assert.match(both.summary[0], /上がりました。どちらの録音も抜けを聞き取りきれていないので、録った場所と位置が同じときだけの目安です。$/)
  // 抜けに差が無ければ、間隔のむらの差として比べられる
  assert.equal(compare(rhythmOf(95, '0 / 119 発'), rhythmOf(50, '—')).checks[1].trend, -1)
  assert.equal(compare(rhythmOf(50, '—'), rhythmOf(95, '—')).checks[1].trend, 1)
})

test('重ね描きは、ふかしの上がりぎわでそろえる', () => {
  const side = (id: DemoId) => ({ analysis: demos[id].analysis, report: demos[id].report })
  const { before, after, hop, duration } = lineUp(side('uneven'), side('single'))
  const foot = (rpm: Float32Array, idle: number) => {
    let i = rpm.indexOf(Math.max(...rpm))
    while (rpm[i] > 1.5 * idle) i--
    return i * hop
  }
  assert.ok(Math.abs(foot(before, 1250) - foot(after, 1250)) < 0.1, `${foot(before, 1250)} ${foot(after, 1250)}`)
  assert.ok(Math.abs(duration - Math.max(before.length, after.length) * hop) < 1e-9)
})
