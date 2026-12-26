import type { Clip } from '../types.ts'

declare global {
  interface Navigator {
    /** iOS の Safari だけにある */
    audioSession?: { type: string }
  }
}

export type Slot = 'now' | 'base'

/** 聞き比べでそろえる大きさ（実効値）と、音割れさせない上限 */
const LOUD = 0.1
const PEAK = 0.95
/** 音量を動かす時定数（秒）。つなぎ目でプツッと鳴らないだけの長さ */
const FADE = 0.005

/** 大きさをそろえる倍率。0.1 秒ごとの強さのうち、平均の半分以上の所（エンジンがよく鳴っている所）の実効値を LOUD に合わせる */
export function loudnessGain({ pcm, rate }: Clip): number {
  const size = Math.round(rate / 10)
  const powers: number[] = []
  let peak = 0
  for (let from = 0; from < pcm.length; from += size) {
    let sum = 0
    for (let i = from; i < Math.min(pcm.length, from + size); i++) {
      sum += pcm[i] ** 2
      peak = Math.max(peak, Math.abs(pcm[i]))
    }
    powers.push(sum / size)
  }
  if (!peak) return 1
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
  const half = mean(powers) / 2
  return Math.min(LOUD / Math.sqrt(mean(powers.filter((p) => p >= half))), PEAK / peak)
}

export class Player {
  /** 再生、一時停止、終わり、切り替えのたびに呼ぶ */
  onchange: () => void = () => {}
  #ctx: AudioContext | undefined
  #tracks: Record<Slot, { buffer: AudioBuffer; level: number } | null> = { now: null, base: null }
  #slot: Slot = 'now'
  #voice: { source: AudioBufferSourceNode; gain: GainNode; since: number } | null = null
  /** 止まっている位置。鳴っているあいだは、鳴らし始めた位置 */
  #offset = 0

  get slot(): Slot {
    return this.#slot
  }

  get playing(): boolean {
    return this.#voice !== null
  }

  get duration(): number {
    return this.#tracks[this.#slot]?.buffer.duration ?? 0
  }

  /** いま耳に届いている位置（秒）。出力の遅れを差し引く。outputLatency は Safari に無い */
  get time(): number {
    return this.#at(this.#ctx ? this.#ctx.baseLatency + (this.#ctx.outputLatency ?? 0) : 0)
  }

  /** 押した直後に呼んでおくと、時間のかかる解析のあとでも、続けて音を出せる（iPhone は操作の直後でないと音を始められない） */
  wake(): AudioContext {
    // 消音スイッチで消えず、録音のあとも受話口ではなくスピーカーから鳴るようにする
    if (navigator.audioSession) navigator.audioSession.type = 'playback'
    this.#ctx ??= new AudioContext()
    void this.#ctx.resume()
    return this.#ctx
  }

  load(slot: Slot, clip: Clip | null): void {
    this.#tracks[slot] = null
    if (clip) {
      const buffer = new AudioBuffer({ length: clip.pcm.length, sampleRate: clip.rate })
      buffer.getChannelData(0).set(clip.pcm)
      this.#tracks[slot] = { buffer, level: loudnessGain(clip) }
    }
    // 今の音を聞いている裏で基準を入れ替えただけなら、そのまま続ける
    if (slot === 'base' && this.#slot === 'now') return
    this.#hush()
    this.#slot = 'now'
    this.#offset = 0
    this.onchange()
  }

  play(slot: Slot = this.#slot): void {
    if (!this.#tracks[slot] || (this.playing && slot === this.#slot)) return
    // 長さの違う録音どうしは、全体に対する割合で位置を合わせる。最後まで聞いたあとは頭から
    const done = this.duration ? this.#at() / this.duration : 0
    this.#slot = slot
    this.#start(done < 1 ? done * this.duration : 0)
    this.onchange()
  }

  pause(): void {
    if (!this.playing) return
    this.#offset = this.#at()
    this.#hush()
    this.onchange()
  }

  seek(seconds: number): void {
    const to = Math.max(0, Math.min(this.duration, seconds))
    if (this.playing) this.#start(to)
    else this.#offset = to
  }

  /** 音を作り終えた位置から、lag 秒だけ手前 */
  #at(lag = 0): number {
    if (!this.#voice) return this.#offset
    return Math.min(this.duration, this.#offset + Math.max(0, this.#ctx!.currentTime - lag - this.#voice.since))
  }

  #start(offset: number): void {
    this.#hush()
    const ctx = this.wake()
    const { buffer, level } = this.#tracks[this.#slot]!
    const source = new AudioBufferSourceNode(ctx, { buffer })
    const gain = new GainNode(ctx, { gain: 0 })
    source.connect(gain).connect(ctx.destination)
    // currentTime ちょうどだと、次に音を作るときにはフェードが過ぎている。1 回ぶん先に置く
    const since = ctx.currentTime + ctx.baseLatency
    gain.gain.setTargetAtTime(level, since, FADE)
    source.start(since, offset)
    const voice = { source, gain, since }
    source.onended = () => {
      if (this.#voice !== voice) return
      this.#voice = null
      this.#offset = this.duration
      this.onchange()
    }
    this.#voice = voice
    this.#offset = offset
  }

  #hush(): void {
    if (!this.#voice) return
    const { source, gain } = this.#voice
    const at = this.#ctx!.currentTime + this.#ctx!.baseLatency
    gain.gain.setTargetAtTime(0, at, FADE)
    source.stop(at + 8 * FADE)
    this.#voice = null
  }
}
