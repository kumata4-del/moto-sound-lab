/** 低いビットレートの圧縮を通した録音でも、ひどく割れた音は止め、割れていない音は止めない。本物の MP3 と AAC を ffmpeg で作る */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { analyze } from '../src/dsp/analyze.ts'
import { DEMOS } from '../src/synth/demos.ts'
import { synthesize } from '../src/synth/engine.ts'
import type { Analysis } from '../src/types.ts'

const CODECS = [['48k MP3', 'mp3', '48k'], ['64k MP3', 'mp3', '64k'], ['48k AAC', 'adts', '48k']] as const
const skip = spawnSync('ffmpeg', ['-version']).status === 0 ? false : 'ffmpeg が無いので、本物の圧縮では確かめていない'
const triple = synthesize({ angles: [0, 240, 480], idle: 1150, peak: 8000, seed: 6 })

function ffmpeg(args: string[], input: Uint8Array): Buffer {
  const { status, stdout, stderr } = spawnSync('ffmpeg', ['-v', 'error', ...args, '-'], { input, maxBuffer: 2 ** 28 })
  assert.equal(status, 0, String(stderr))
  return stdout
}

/** 16 ビットにして gain 倍し（±1 で切れる）、level 倍に下げてから圧縮し、聞くときのように戻す */
function squeeze(pcm: Float32Array, rate: number, format: string, bits: string, gain = 1, level = 1): Analysis {
  const pcm16 = Int16Array.from(pcm, v => Math.round(level * Math.round(32767 * Math.max(-1, Math.min(1, gain * v)))))
  const raw = ['-ar', String(rate), '-ac', '1']
  const file = ffmpeg(['-f', 's16le', ...raw, '-i', '-', '-b:a', bits, '-f', format], new Uint8Array(pcm16.buffer))
  return analyze({ name: '', rate, pcm: new Float32Array(new Uint8Array(ffmpeg(['-i', '-', '-f', 'f32le', ...raw], file)).buffer) })
}

for (const [name, format, bits] of CODECS) {
  test(`ひどく割れたあとに音量を下げ、${name} にした録音も保留する`, { skip }, () => {
    const analysis = squeeze(triple.pcm, triple.rate, format, bits, 35, 0.12)
    assert.deepEqual([analysis.clipping, analysis.guesses], ['heavy', []])
  })
}

for (const [id, { pcm, rate }] of [...DEMOS.map(d => [d.id, synthesize(d.spec)] as const), ['triple', triple] as const]) {
  test(`割れていない ${id} は、圧縮しても保留しない`, { skip }, () => {
    const plain = analyze({ name: '', rate, pcm })
    assert.equal(plain.clipping, 'none')
    for (const [name, format, bits] of CODECS) {
      const { clipping, guesses } = squeeze(pcm, rate, format, bits)
      assert.deepEqual([clipping, guesses[0]?.kind], ['none', plain.guesses[0]!.kind], name)
    }
  })
}
