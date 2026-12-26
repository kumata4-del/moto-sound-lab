import type { Clip } from '../types.ts'

export const MAX_SECONDS = 60
export const RATE = 44100
/** これより大きい動画は、丸ごと読み込むとスマホのタブを落としかねないので、再生しながら読み取る（目安の値） */
const MAX_BYTES = 500e6
/** 再生しながら読み取るとき、はじめがこれだけ無音なら音声なしとみなす（秒） */
const SILENT_SECONDS = 5

/** 全チャンネルの平均を、先頭から limit 標本まで */
export function mono(channels: Float32Array[], limit: number): Float32Array {
  const out = new Float32Array(Math.min(limit, channels[0].length))
  for (const channel of channels) for (let i = 0; i < out.length; i++) out[i] += channel[i] / channels.length
  // 圧縮音声を戻すと 1 をわずかに超えることがある
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]))
  return out
}

async function decode(data: ArrayBuffer): Promise<{ pcm: Float32Array; cut: boolean }> {
  const sound = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(data)
  const channels = Array.from({ length: sound.numberOfChannels }, (_, i) => sound.getChannelData(i))
  return { pcm: mono(channels, MAX_SECONDS * RATE), cut: sound.length > MAX_SECONDS * RATE }
}

/** 書き取った音から前後の無音（0 の続き）を落とし、RATE にそろえる。すべて無音なら空 */
export async function toRate(tape: Float32Array<ArrayBuffer>, rate: number): Promise<Float32Array> {
  const pcm = tape.subarray(tape.findIndex((x) => x !== 0), tape.findLastIndex((x) => x !== 0) + 1)
  if (!pcm.length) return pcm
  // WAV の頭 44 バイト。RIFF、WAVE、fmt（32 ビット浮動小数、1 チャンネル）、data
  const head = Uint32Array.of(0x46464952, 36 + pcm.byteLength, 0x45564157, 0x20746d66, 16, 0x10003, rate, rate * 4, 0x200004, 0x61746164, pcm.byteLength)
  // AudioBufferSourceNode の変換は直線補間で高音が濁るので、decodeAudioData に任せる
  return (await decode(await new Blob([head, pcm]).arrayBuffer())).pcm
}

/** ctx を流れる音を seconds 秒まで書き取る。いっぱいになったら onFull を呼ぶ */
export async function openTape(ctx: AudioContext, seconds: number, onFull: () => void) {
  await ctx.audioWorklet.addModule(new URL('./capture.worklet.js', import.meta.url))
  const node = new AudioWorkletNode(ctx, 'capture', { channelCount: 1, channelCountMode: 'explicit' })
  const pcm = new Float32Array(seconds * ctx.sampleRate)
  let length = 0
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const block = e.data.subarray(0, pcm.length - length)
    pcm.set(block, length)
    length += block.length
    if (length === pcm.length) onFull()
  }
  // 出口につながっていない部品を動かさないブラウザがある
  node.connect(ctx.destination)
  return { node, heard: () => pcm.subarray(0, length) }
}

/** decodeAudioData が開けない動画（Safari の一部の MOV など）を、スピーカーには出さずに再生しながら書き取る。onProgress が false を返したら、やめる */
async function listen(file: File, onProgress: (done: number) => boolean): Promise<{ pcm: Float32Array; cut: boolean }> {
  onProgress(0)
  const url = URL.createObjectURL(file)
  const media = new Audio(url)
  const ctx = new AudioContext()
  try {
    const tape = await openTape(ctx, MAX_SECONDS, () => media.pause())
    ctx.createMediaElementSource(media).connect(tape.node)
    const finished = new Promise<void>((resolve) => {
      media.onpause = media.onended = media.onerror = () => resolve()
    })
    media.ontimeupdate = () => {
      const wanted = onProgress(Math.min(1, media.currentTime / Math.min(media.duration, MAX_SECONDS) || 0))
      if (!wanted || (media.currentTime > SILENT_SECONDS && tape.heard().every((x) => x === 0))) media.pause()
    }
    const start = (): Promise<unknown> =>
      Promise.all([media.play(), ctx.resume()]).catch((e: Error) => {
        if (e.name !== 'NotAllowedError') throw e
        // Safari は操作の直後でないと音を始められないので、次のタップを待つ。なぞっただけのタップは断られるので、また待つ
        const waiting = new AbortController()
        return new Promise((resolve, reject) => {
          const tapped = () => {
            waiting.abort()
            // 「やめる」を押したタップで鳴らし始めない
            if (onProgress(0)) start().then(resolve, reject)
            else reject(e)
          }
          // iOS は、押せない場所のタップでは click を出さない
          for (const type of ['click', 'touchend']) addEventListener(type, tapped, { signal: waiting.signal })
        })
      })
    await start()
    await finished
    return { pcm: await toRate(tape.heard(), ctx.sampleRate), cut: !media.ended }
  } finally {
    media.pause()
    URL.revokeObjectURL(url)
    void ctx.close()
  }
}

/** 音声・動画ファイルを Clip にする。onProgress は、再生しながら読み取るとき（実時間がかかる）だけ 0〜1 で呼ぶ。false を返すと、やめる */
export async function clipFromFile(file: File, onProgress: (done: number) => boolean): Promise<{ clip: Clip; cut: boolean }> {
  if (!file.size) throw new Error('ファイルが空です。保存が終わっているか確かめて、選び直してください。')
  const whole = file.size < MAX_BYTES && (await file.arrayBuffer().then(decode).catch(() => null))
  const { pcm, cut } =
    whole ||
    (await listen(file, onProgress).catch((cause) => {
      throw new Error('このファイルは開けませんでした。MP4、MOV、WebM、WAV、MP3、M4A のどれかで保存し直して、選んでください。', { cause })
    }))
  if (!pcm.length) throw new Error(`音声が入っていないか、はじめの ${SILENT_SECONDS} 秒が無音です。エンジン音の入ったファイルを選んでください。`)
  return { clip: { name: file.name, rate: RATE, pcm }, cut }
}
