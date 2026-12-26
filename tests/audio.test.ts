import assert from 'node:assert/strict'
import test from 'node:test'
import { mono } from '../src/audio/decode.ts'
import { loudnessGain } from '../src/audio/player.ts'
import { pack, unpack } from '../src/audio/store.ts'
import type { Base } from '../src/audio/store.ts'
import type { Clip } from '../src/types.ts'

const RATE = 8000
/** 秒ごとの振幅を並べた 100 Hz の音 */
const tone = (...amps: number[]): Clip => ({
  name: 'tone',
  rate: RATE,
  pcm: Float32Array.from({ length: amps.length * RATE }, (_, i) => amps[Math.floor(i / RATE)] * Math.sin((2 * Math.PI * 100 * i) / RATE)),
})
const rms = (pcm: Float32Array) => Math.sqrt(pcm.reduce((sum, x) => sum + x * x, 0) / pcm.length)
const near = (a: number, b: number, within: number) => assert.ok(Math.abs(a - b) <= within, `${a} と ${b} の差が ${within} を超えた`)

test('mono は平均を取り、先頭だけ残し、±1 に収める', () => {
  assert.deepEqual([...mono([Float32Array.of(1, 0.5, 0.25), Float32Array.of(0, 0.5, -0.25)], 2)], [0.5, 0.5])
  assert.deepEqual([...mono([Float32Array.of(1.5, -1.5, 0.5)], 10)], [1, -1, 0.5])
})

test('loudnessGain は鳴っている所の大きさをそろえ、音割れさせない', () => {
  // 大きさも、静かな所の割合も違う 2 本
  const a = tone(0.01, 0.4)
  const b = tone(0.005, 0.005, 0.005, 0.1, 0.1)
  const level = (clip: Clip) => rms(clip.pcm.subarray(-RATE)) * loudnessGain(clip)
  near(level(a) / level(b), 1, 0.01)

  const knock = tone(0.01, 0.01)
  knock.pcm[500] = 1
  assert.ok(loudnessGain(knock) < 1)
  assert.equal(loudnessGain(tone(0)), 1)
})

const base: Base = { clip: tone(0.3), engine: { kind: 'vtwin', stroke: 4 }, octave: 0, title: 'マフラー交換前', at: 1_766_700_000_000 }

test('基準の波形は 16 ビットで往復しても変わらない', () => {
  const back = unpack(structuredClone(pack(base)))!
  assert.equal(pack(base).clip.pcm.BYTES_PER_ELEMENT, 2)
  base.clip.pcm.forEach((x, i) => near(back.clip.pcm[i], x, 0.5001 / 32767))
  assert.deepEqual({ ...back, clip: null }, { ...base, clip: null })
  assert.deepEqual([...pack({ ...base, clip: { ...base.clip, pcm: Float32Array.of(2, -2) } }).clip.pcm], [32767, -32767])
})

test('壊れた基準は受け取らない', () => {
  const good = pack(base)
  const broken: unknown[] = [
    undefined, null, 5, 'x', {},
    { ...good, clip: null },
    { ...good, clip: { ...good.clip, pcm: [1, 2, 3] } },
    { ...good, clip: { ...good.clip, pcm: new Int16Array() } },
    { ...good, clip: { ...good.clip, rate: NaN } },
    { ...good, clip: { ...good.clip, rate: '44100' } },
    { ...good, engine: { kind: 'six', stroke: 4 } },
    { ...good, engine: { kind: 'four', stroke: 3 } },
    { ...good, octave: undefined },
    { ...good, title: 1 },
    { ...good, at: Infinity },
  ]
  for (const value of broken) assert.equal(unpack(value), null)
  assert.ok(unpack(good))
})
