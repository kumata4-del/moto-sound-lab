import type { Clip } from '../types.ts'
import { openTape, RATE, toRate } from './decode.ts'

/** 録音の長さの下限と上限（秒）。上限に着くと、書き取りとマイクは自分で止まる */
export const MIN = 5
export const MAX = 20

export interface Recording {
  /** 録音中の波形とスペクトルを描くため */
  analyser: AnalyserNode
  /** ここまでに書き取った長さ */
  seconds(): number
  stop(): Promise<Clip>
  cancel(): void
}

const TROUBLE: Record<string, string> = {
  NotAllowedError: 'マイクの使用が許可されていません。アドレスバーの左にあるアイコンからマイクを許可して、もう一度お試しください。端末の設定で、ブラウザのマイクが切れていることもあります。',
  NotFoundError: 'マイクが見つかりません。マイクをつなぐか、録音済みのファイルを選んでください。',
  NotReadableError: 'マイクを使えません。通話や録音など、ほかのアプリを閉じてから、もう一度お試しください。',
}

export async function startRecording(): Promise<Recording> {
  // https でないページと、一部のアプリ内ブラウザには無い
  if (!navigator.mediaDevices) throw new Error('この開き方ではマイクを使えません。Safari か Chrome で開き直すか、カメラや録音アプリで録ったファイルを選んでください。')
  let stream: MediaStream | undefined
  let ctx: AudioContext | undefined
  const release = () => {
    stream?.getTracks().forEach((track) => track.stop())
    ctx?.close().catch(() => {}) // 2 回目は断られるだけ
  }
  try {
    // 再生用（playback）のままだと、iOS は録音を断る
    if (navigator.audioSession) navigator.audioSession.type = 'auto'
    // エンジンの連続音を雑音として消されないよう、端末の補正をすべて切る
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    })
    // マイクを開くと端末の標本化周波数が変わることがあるので、そのあとに作る
    ctx = new AudioContext()
    const { sampleRate } = ctx
    const tape = await openTape(ctx, MAX, release)
    const analyser = ctx.createAnalyser()
    ctx.createMediaStreamSource(stream).connect(analyser).connect(tape.node)
    // 録音中にマイクを抜かれたとき
    stream.getAudioTracks()[0].onended = release
    await ctx.resume()
    // 音が流れ始めるまで 1 秒以上かかる端末がある。録れていないうちに「録音中」と出さない（待つのは 5 秒まで）
    for (let i = 0; i < 100 && !tape.heard().length; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    return {
      analyser,
      seconds: () => tape.heard().length / sampleRate,
      async stop() {
        release()
        const pcm = await toRate(tape.heard(), sampleRate)
        if (!pcm.length) throw new Error('マイクから音が届きませんでした。マイクの消音と接続を確かめて、もう一度お試しください。')
        return { name: 'マイク録音', rate: RATE, pcm }
      },
      cancel: release,
    }
  } catch (cause) {
    release()
    throw new Error(TROUBLE[(cause as Error).name] ?? '録音を始められませんでした。ページを開き直すか、録音済みのファイルを選んでください。', { cause })
  }
}
