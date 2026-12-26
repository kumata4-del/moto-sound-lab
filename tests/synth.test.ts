import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEMOS } from '../src/synth/demos.ts'
import type { DemoId } from '../src/synth/demos.ts'
import { synthesize } from '../src/synth/engine.ts'

const made = Object.fromEntries(DEMOS.map((d) => [d.id, synthesize(d.spec)])) as Record<DemoId, ReturnType<typeof synthesize>>

/** low〜high Hz だけを残す（2 次のバターワースを 2 段ずつ） */
function band(x: Float32Array, rate: number, low: number, high: number) {
  const y = Float64Array.from(x)
  for (const [hz, side] of [[low, 1], [low, 1], [high, -1], [high, -1]]) {
    const cos = Math.cos(2 * Math.PI * hz / rate)
    const a = Math.sin(2 * Math.PI * hz / rate) * Math.SQRT1_2
    let x1 = 0
    let x2 = 0
    let y1 = 0
    let y2 = 0
    for (let i = 0; i < y.length; i++) {
      const v = ((1 + side * cos) / 2 * (y[i] - 2 * side * x1 + x2) + 2 * cos * y1 - (1 - a) * y2) / (1 + a)
      x2 = x1
      x1 = y[i]
      y2 = y1
      y1 = v
      y[i] = v
    }
  }
  return y
}
/** p 乗の平均 */
function mean(x: ArrayLike<number>, p = 1) {
  let sum = 0
  for (let i = 0; i < x.length; i++) sum += p === 1 ? x[i] : x[i] ** p
  return sum / x.length
}
const cut = (id: DemoId, from: number, to: number) => made[id].pcm.subarray(Math.round(from * made[id].rate), Math.round(to * made[id].rate))
const loudest = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)

test('アイドリングと最高回転が指定どおりで、大きい単気筒はレース用の 4 気筒よりゆっくり上がって落ちる', () => {
  const pace = DEMOS.map(({ id, spec }) => {
    const { hop, rpm } = made[id].truth
    const target = Math.max(...(spec.revs ?? [{ rpm: spec.peak }]).map((r) => r.rpm))
    const top = rpm.indexOf(Math.max(...rpm))
    assert.ok(Math.abs(rpm[top] / target - 1) < 0.02, `${id} の最高回転 ${rpm[top]}`)
    for (const idle of [rpm.slice(0, 5 / hop), rpm.slice(-1.5 / hop)]) assert.ok(Math.abs(mean(idle) / spec.idle - 1) < 0.05, `${id} のアイドリング ${mean(idle)}`)
    // 真ん中の回転を通ってから戻るまで
    const half = (spec.idle + target) / 2
    const from = rpm.findLastIndex((v, i) => i < top && v < spec.idle * 1.15)
    return { id, up: rpm.findIndex((v, i) => i > from && v > half) - from, down: rpm.findIndex((v, i) => i > top && v < half) - top }
  })
  const [single, , four] = pace
  assert.ok(single.up > four.up && single.down > four.down, JSON.stringify(pace))
  const swing = made.uneven.truth.rpm.slice(0, 700)
  for (const v of [Math.max(...swing) / 1250 - 1, 1 - Math.min(...swing) / 1250]) assert.ok(v > 0.09 && v < 0.14, `波打ち ${v}`)
})

test('爆発は気筒の並びどおりの角度で起き、その時刻に音が立ち上がる', () => {
  for (const angles of [[0], [0, 360], [0, 180], [0, 270], [0, 240, 480], [0, 180, 360, 540]]) {
    const { pcm, rate, truth } = synthesize({ angles, idle: 1400, peak: 7000, seed: 5, seconds: 4, revs: [] })
    const gaps = angles.map((): number[] => [])
    truth.fires.slice(1).forEach((f, i) => gaps[truth.fires[i].cyl].push((f.t - truth.fires[i].t) * 6 * mean(truth.rpm)))
    angles.forEach((a, k) => {
      const want = (angles[k + 1] ?? 720) - a
      assert.ok(Math.abs(mean(gaps[k]) - want) < 4, `${angles} の ${k + 1} 番から次まで ${mean(gaps[k])}°`)
    })
    const rise = truth.fires.slice(1, -1).map(({ t }) => {
      const at = Math.round(t * rate)
      return Math.max(...pcm.subarray(at, at + 0.002 * rate)) - Math.max(...pcm.subarray(at - 0.001 * rate, at))
    })
    assert.ok(Math.min(...rise) > 0.3 * loudest(pcm), `${angles} の立ち上がり ${Math.min(...rise)}`)
  }
})

test('健康なエンジンは高い音が小さく、noisy だけに 2–8 kHz の打音がある', () => {
  const [single, vtwin, four, noisy] = (['single', 'vtwin', 'four', 'noisy'] as const).map((id) => {
    const idle = cut(id, 0.5, 5)
    const high = band(idle, 44100, 2000, 8000)
    return { db: 10 * Math.log10(mean(high, 2) / mean(band(idle, 44100, 30, 800), 2)), kurtosis: mean(high, 4) / mean(high, 2) ** 2 }
  })
  assert.ok(Math.max(single.db, vtwin.db, four.db) < -18, `${single.db} ${vtwin.db} ${four.db} dB`)
  assert.ok(noisy.db > four.db + 8, `${noisy.db} dB`)
  assert.ok(noisy.kurtosis > 6, `尖度 ${noisy.kurtosis}`)
})

test('失火は 8〜11 発に 1 回で、その回だけ音が抜ける', () => {
  const idle = made.uneven.truth.fires.filter((f) => f.t < 7.9)
  const power = idle.map((f) => mean(cut('uneven', f.t, f.t + 0.03), 2))
  const usual = mean(power.filter((_, i) => !idle[i].miss))
  const missed = idle.flatMap((f, i) => (f.miss ? [i] : []))
  assert.ok(missed.length >= 6)
  for (const i of missed) assert.ok(power[i] < usual / 30, `${idle[i].t} 秒`)
  for (const [i, at] of missed.slice(1).entries()) assert.ok(at - missed[i] >= 8 && at - missed[i] <= 11)
  for (const id of ['single', 'vtwin', 'four', 'noisy'] as const) assert.ok(made[id].truth.fires.every((f) => !f.miss))
})

test('破裂音は回転が落ちる間だけに出て、まわりの排気音の 2 倍以上ある', () => {
  for (const { id } of DEMOS) assert.equal(made[id].truth.bangs.length, id === 'noisy' ? 3 : 0)
  const { bangs, rpm, hop } = made.noisy.truth
  for (const t of bangs) {
    assert.ok(rpm[Math.round((t + 0.1) / hop)] < rpm[Math.round((t - 0.1) / hop)] - 300)
    const around = Math.max(loudest(cut('noisy', t - 0.15, t - 0.002)), loudest(cut('noisy', t + 0.08, t + 0.2)))
    assert.ok(loudest(cut('noisy', t, t + 0.05)) > 2 * around, `${t} 秒`)
  }
})

test('音割れ・直流・端の雑音がなく、種が同じなら同じ音になる', () => {
  for (const { id, spec } of DEMOS) {
    const { pcm, truth } = made[id]
    assert.ok(loudest(pcm) > 0.7 && loudest(pcm) < 0.95 && Math.abs(mean(pcm)) < 1e-3, id)
    assert.ok(Math.abs(pcm[0]) < 1e-3 && Math.abs(pcm[pcm.length - 1]) < 1e-3, id)
    if (id === 'uneven') {
      assert.deepEqual(synthesize(spec), made[id])
      assert.notDeepEqual(synthesize({ ...spec, seed: 1 }).truth.fires, truth.fires)
    }
  }
})
