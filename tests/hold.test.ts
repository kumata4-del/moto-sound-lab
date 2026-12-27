/** 当てにならない判定を出さずに止める場面: 気筒や倍率の選択が違う比較と、重度の音割れ */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare } from '../src/compare.ts'
import { analyze } from '../src/dsp/analyze.ts'
import { diagnose } from '../src/dsp/diagnose.ts'
import { DEMOS } from '../src/synth/demos.ts'
import { synthesize } from '../src/synth/engine.ts'
import { ENGINES, type Analysis, type EngineKind } from '../src/types.ts'
import type { Ctx } from '../src/ui/draw.ts'
import { drawKarte } from '../src/ui/karte.ts'

const side = (analysis: Analysis, kind: EngineKind, stroke: 2 | 4 = 4, octave = 0) => ({ analysis, report: diagnose(analysis, { kind, stroke }, octave) })
const { pcm: rough, rate } = synthesize(DEMOS.find(d => d.id === 'uneven')!.spec)
const uneven = analyze({ name: '', rate, pcm: rough })

/** 健康な 3 気筒を gain 倍して、±1 で頭を切る。そのあと level 倍に下げる */
const { pcm: clean } = synthesize({ angles: [0, 240, 480], idle: 1150, peak: 8000, seed: 6 })
const loud = (gain: number, level = 1) => analyze({ name: '', rate, pcm: clean.map(v => level * Math.max(-1, Math.min(1, gain * v))) })
const [whole, light, heavy] = [loud(1), loud(6), loud(35)]

test('同じ録音どうしなら、片方だけ気筒・ストローク・倍率を変えても、改善とも悪化とも言わない', () => {
  const before = side(uneven, 'single')
  for (const [after, word] of [[side(uneven, 'single', 4, -1), '倍率'], [side(uneven, 'single', 4, 1), '倍率'], [side(uneven, 'four'), '気筒'], [side(uneven, 'single', 2), 'ストローク']] as const) {
    for (const [b, a] of [[before, after], [after, before]]) {
      const { warning, speed, checks, summary } = compare(b, a)
      assert.match(warning, new RegExp(`Before と After で[^。]*${word}の選択が違うので`))
      assert.ok([...speed, ...checks].every(r => r.trend === 0), word)
      for (const row of [...speed, checks[0], checks[1]]) assert.equal(row.change, '比較不可', `${word} ${row.label}`)
      assert.deepEqual([checks[0], checks[1]].flatMap(r => [r.before, r.after]), ['—', '—', '—', '—'])
      assert.doesNotMatch(summary.join(), /アイドリング|爆発リズム|ほぼ同じ/)
    }
  }
})

test('エンジンを聞き取れなかった録音とは、選び方の違いではなく、測れていないことを理由に比べない', () => {
  let seed = 1
  const noise = analyze({ name: '', rate, pcm: Float32Array.from({ length: 4 * rate }, () => 0.4 * ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5)) })
  assert.deepEqual([noise.guesses.length, noise.clipping], [0, 'none'])
  const { warning, checks, summary } = compare(side(uneven, 'four', 4, -1), side(noise, 'single'))
  assert.equal(warning, '')
  assert.ok(checks.every(r => r.change === '' && r.after === '測定なし'))
  assert.match(summary[0], /^アイドリング安定度は、After の録音で測れていないので比べられません。$/)
})

test('同じ選択どうしなら、倍率を変えていても、いつもどおり差を出す', () => {
  const healthy = analyze({ name: '', rate, pcm: synthesize(DEMOS.find(d => d.id === 'single')!.spec).pcm })
  for (const octave of [0, -1]) {
    const same = compare(side(uneven, 'single', 4, octave), side(uneven, 'single', 4, octave))
    assert.equal(same.warning, '')
    assert.ok([...same.speed, ...same.checks].every(r => r.change === '±0' || r.change === ''))
    const better = compare(side(uneven, 'single', 4, octave), side(healthy, 'single', 4, octave))
    assert.equal(better.checks[0].trend, 1)
    assert.match(better.summary[0], /アイドリング安定度の点数が \d+ から \d+ に上がりました/)
  }
})

test('選択が違っても比べる 2 項目は、どの気筒・ストローク・倍率でも同じ点数になる', () => {
  const scores = ENGINES.flatMap(({ kind }) => ([2, 4] as const).flatMap(stroke => [-1, 0, 1].map(octave => side(uneven, kind, stroke, octave).report.checks.slice(2).map(c => c.score).join())))
  assert.deepEqual([...new Set(scores)].length, 1, scores.join(' '))
})

test('重度の音割れでは、気筒も回転数も診断も出さずに保留する', () => {
  assert.equal(whole.guesses[0].kind, 'triple')
  // 割れたあとに音量を下げて圧縮すると、頭は振り切れの手前にあり、ところどころ 3 割ほど飛び出す。突発音が 1 つ入ることもある
  const spiky = clean.map((v, i) => 0.6 * Math.max(-1, Math.min(1, 35 * v)) * (i % 5000 ? 1 : 1.3))
  // 低いビットレートの圧縮では、平らだった頭がさざ波になって、つぶれた高さの上下へ 1 割ほど散る
  let seed = 1
  const dice = () => (seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5
  const rippled = clean.map(v => 0.12 * (Math.max(-1, Math.min(1, 35 * v)) + 0.2 * (dice() + dice() + dice())))
  for (const analysis of [heavy, loud(35, 0.5), ...[spiky, rippled].map(pcm => analyze({ name: '', rate, pcm }))]) {
    assert.equal(analysis.clipping, 'heavy')
    assert.deepEqual(analysis.guesses, [])
    for (const { kind } of ENGINES) {
      const { report } = side(analysis, kind)
      assert.ok(report.rpm.every(v => v === 0) && !report.idle && !report.peak && !report.strikes.length && !report.bangs.length)
      for (const c of report.checks) {
        assert.deepEqual([c.grade, c.score, c.facts], ['hold', null, []], c.name)
        assert.match(c.comment, /離れて録り直して/)
      }
      assert.equal(report.voice.name, '判定保留')
      assert.equal(report.notes.length, 1)
      assert.match(report.notes[0], /音割れがひどい.*離れる.*録り直して/)
    }
  }
})

test('音割れの割合が 8% なら測り、20% なら保留する。あとで音量を下げても変わらない', () => {
  const { pcm } = synthesize(DEMOS.find(d => d.id === 'vtwin')!.spec)
  const size = pcm.map(Math.abs).sort()
  const cut = (share: number) => {
    const limit = size[Math.floor((1 - share) * size.length)]!
    return analyze({ name: '', rate, pcm: pcm.map(v => 0.5 * Math.max(-1, Math.min(1, v / limit))) })
  }
  assert.deepEqual([cut(0.08).clipping, cut(0.08).guesses[0]?.kind, cut(0.2).clipping], ['none', 'vtwin', 'heavy'])
})

test('同じ形の波が続くアイドリングだけの録音を、音割れと間違えない', () => {
  for (const [angles, idle] of [[[0], 1800], [[0, 240, 480], 900], [[0, 240, 480], 2500], [[0, 180, 360, 540], 1300], [[0, 180, 360, 540], 2500]] as const) {
    const { pcm } = synthesize({ angles: [...angles], idle, peak: 8000, seed: 2, seconds: 5, revs: [] })
    assert.equal(analyze({ name: '', rate, pcm }).clipping, 'none', `${angles.length} 気筒 ${idle} rpm`)
  }
})

test('音の無い所が長くても、重度の音割れを見落とさない', () => {
  const pcm = new Float32Array(20 * rate)
  pcm.set(clean.subarray(0, 3 * rate).map(v => Math.max(-1, Math.min(1, 35 * v))), 10 * rate)
  assert.equal(analyze({ name: '', rate, pcm }).clipping, 'heavy')
})

test('軽い音割れでは、注意だけを添えて、割れていないときと同じ判定を出す', () => {
  assert.deepEqual([whole.clipping, light.clipping], ['none', 'some'])
  const [a, b] = [whole, light].map(x => side(x, x.guesses[0].kind).report)
  assert.equal(light.guesses[0].kind, 'triple')
  assert.ok(Math.abs(b.idle!.rpm / a.idle!.rpm - 1) < 0.01 && Math.abs(b.peak!.rpm / a.peak!.rpm - 1) < 0.01, `${b.idle!.rpm} ${b.peak!.rpm}`)
  assert.deepEqual(b.checks.slice(0, 3).map(c => c.grade), a.checks.slice(0, 3).map(c => c.grade))
  assert.match(b.notes[0], /^音割れしています/)
})

test('重度の音割れとは、どちらが割れていても比べない', () => {
  const [ok, bad] = [side(whole, 'triple'), side(heavy, 'single')]
  for (const [b, a, name] of [[ok, bad, 'After'], [bad, ok, 'Before'], [bad, bad, 'Before と After']] as const) {
    const { warning, speed, checks, bands, summary } = compare(b, a)
    assert.match(warning, new RegExp(`^${name} の録音は音割れがひどく.*離れて録り直した`))
    assert.ok([...speed, ...checks, ...bands].every(r => r.change === '比較不可' && r.trend === 0))
    assert.deepEqual(summary, [])
  }
  const { checks, bands } = compare(ok, bad)
  assert.ok(checks.every(r => r.after === '判定保留') && bands.every(r => r.after === '—'))
})

/** カルテに書かれた文字を集める */
function printed(analysis: Analysis, bike = ''): string[] {
  const texts: string[] = []
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (o, key: string) => o[key] ?? (key === 'measureText' ? () => ({ width: 100, actualBoundingBoxLeft: 5, actualBoundingBoxRight: 5 }) : key === 'fillText' ? (text: string) => texts.push(text) : () => ({ data: new Uint8ClampedArray(4 * analysis.spectrogram.cols * analysis.spectrogram.rows) })),
  })
  Object.assign(globalThis, { document: { createElement: () => ({ getContext: () => ctx }) } })
  drawKarte(ctx as unknown as Ctx, { clip: { name: '', rate, pcm: clean }, ...side(analysis, analysis.guesses[0]?.kind ?? 'single') }, bike, new Date(0), ['断り書き。'])
  return texts
}

test('カルテの画像にも、音割れの注意を書く', () => {
  assert.ok(!printed(whole).some(t => t.includes('音割れ')))
  assert.ok(printed(light).some(t => t.startsWith('音割れしています')))
  for (const bike of ['', 'SR400']) {
    const texts = printed(heavy, bike)
    assert.ok(texts.some(t => /音割れがひどいため判定を保留しました。.*離れて録り直して/.test(t)))
    assert.equal(texts.filter(t => t === '判定保留').length, 5)
    assert.doesNotMatch(texts.join(), /良好|気筒|%/)
  }
})
