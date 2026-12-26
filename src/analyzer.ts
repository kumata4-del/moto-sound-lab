import type { Analysis, Clip } from './types.ts'
import type { Job, Reply } from './worker.ts'

let running: { worker: Worker; stop: (reason: Error) => void } | null = null

/** 解析を取りやめたときの印。画面には出さない */
export class Cancelled extends Error {}

/** 画面を止めないよう、別スレッドで解析する。前の解析が残っていれば、それを捨てて始める */
export function run(job: Job, onProgress: (done: number) => void = () => {}): Promise<{ clip: Clip; analysis: Analysis }> {
  cancel()
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    const finish = () => {
      worker.terminate()
      if (running?.worker === worker) running = null
    }
    const stop = (reason: Error) => {
      finish()
      reject(reason)
    }
    running = { worker, stop }
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if ('done' in data) return onProgress(data.done)
      if ('error' in data) return stop(new Error(data.error))
      finish()
      resolve(data)
    }
    // 読み込みに失敗したか、メモリが足りずに落ちたとき
    worker.onerror = () => stop(new Error('解析を始められませんでした。ページを開き直して、もう一度お試しください。'))
    worker.postMessage(job)
  })
}

export function cancel(): void {
  running?.stop(new Cancelled())
}
