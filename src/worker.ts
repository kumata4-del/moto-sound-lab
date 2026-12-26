import { analyze, UnreadableSound } from './dsp/analyze.ts'
import { DEMOS, type DemoId } from './synth/demos.ts'
import { synthesize } from './synth/engine.ts'
import type { Analysis, Clip } from './types.ts'

export type Job = { clip: Clip } | { demo: DemoId }
export type Reply = { done: number } | { clip: Clip; analysis: Analysis } | { error: string }

/** デモも、解析器には波形だけを渡す。合成に使った回転数や失火の時刻は、ここで捨てる */
function play(id: DemoId): Clip {
  const { name, spec } = DEMOS.find(d => d.id === id)!
  const { pcm, rate } = synthesize(spec)
  return { name, rate, pcm }
}

onmessage = ({ data }: MessageEvent<Job>) => {
  const reply = (r: Reply, transfer: Transferable[] = []) => postMessage(r, { transfer })
  try {
    const clip = 'demo' in data ? play(data.demo) : data.clip
    const analysis = analyze(clip, done => reply({ done }))
    reply({ clip, analysis }, [clip.pcm.buffer])
  } catch (e) {
    if (!(e instanceof UnreadableSound)) console.error(e)
    reply({ error: e instanceof UnreadableSound ? e.message : '解析の途中で止まりました。短く切った録音で、もう一度お試しください。' })
  }
}
