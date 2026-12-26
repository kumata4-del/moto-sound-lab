import { MAX, MIN, startRecording } from '../audio/record.ts'
import type { Clip } from '../types.ts'
import { $, Plate } from './dom.ts'
import { drawLiveSpectrum, drawScope } from './draw.ts'

/** 小さすぎる、割れている、とみなす波の高さ */
const FAINT = 0.02
const HOT = 0.98

/** 録音の画面を出し、終わったら音を返す。やめたら null。始められなければ、理由を入れた Error を投げる。show が false なら録らない */
export async function recordClip(show: () => boolean): Promise<Clip | null> {
  const recording = await startRecording()
  if (!show()) {
    recording.cancel()
    return null
  }
  const { analyser } = recording
  analyser.fftSize = 8192
  analyser.smoothingTimeConstant = 0.6
  // 初期値（-100〜-30 dB）のままだと、マフラーの近くではほとんどの棒が振り切れる
  analyser.minDecibels = -90
  analyser.maxDecibels = -10
  const { sampleRate } = analyser.context
  const wave = new Float32Array(analyser.fftSize)
  const bins = new Uint8Array(analyser.frequencyBinCount)
  const [scope, live] = ['wave', 'live'].map(id => new Plate($(id), () => {}))
  const stop = $<HTMLButtonElement>('stop')
  const cue = $('cue')
  /** ゆっくり下がる、最近の波の高さ */
  let level = FAINT

  return new Promise((resolve, reject) => {
    let frame = 0
    const finish = (run: () => Promise<Clip | null>) => {
      cancelAnimationFrame(frame)
      clearInterval(timer)
      removeEventListener('popstate', leave)
      run().then(resolve, reject)
    }
    const end = () => finish(() => recording.stop())
    const leave = () => finish(async () => (recording.cancel(), null))
    stop.onclick = end
    $('quit').onclick = leave
    addEventListener('popstate', leave)

    const draw = () => {
      const seconds = recording.seconds()
      analyser.getFloatTimeDomainData(wave)
      analyser.getByteFrequencyData(bins)
      const peak = wave.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
      level = Math.max(peak, level * 0.98)
      const span = 0.15
      scope.paint((ctx, w, h) => drawScope(ctx, { x: 0, y: 0, w, h }, { pcm: wave, rate: sampleRate, t: wave.length / sampleRate - span / 2, span, gain: 1.5, strikes: [] }))
      live.paint((ctx, w, h) => drawLiveSpectrum(ctx, { x: 0, y: 0, w, h }, bins, sampleRate))
      $('clock').textContent = seconds.toFixed(1)
      stop.disabled = seconds < MIN
      const guide = seconds < MIN ? `アイドリングのまま待ちます。あと ${Math.ceil(MIN - seconds)}\u00a0秒` : `1〜\u20602\u00a0回ふかして戻したら、録音を終えます。${MAX}\u00a0秒で自動で終わります`
      const text = level < FAINT ? `${guide}。音が小さいので、もう少し近づけてください。` : peak > HOT ? `${guide}。音が割れているので、少し離してください。` : `${guide}。`
      if (cue.textContent !== text) cue.textContent = text
      frame = requestAnimationFrame(draw)
    }
    let before = 0
    let stuck = 0
    // 画面を隠して描画が止まっているあいだも見張る
    const timer = setInterval(() => {
      const seconds = recording.seconds()
      stuck = seconds > before ? 0 : stuck + 1
      before = seconds
      if (seconds >= MAX || (stuck > 10 && seconds >= MIN)) end()
      else if (stuck > 10)
        finish(async () => {
          recording.cancel()
          throw new Error('録音が途中で止まりました。マイクの接続や着信を確かめて、もう一度お試しください。')
        })
    }, 200)
    draw()
  })
}
