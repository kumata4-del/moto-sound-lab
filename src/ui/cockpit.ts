import type { Player, Slot } from '../audio/player.ts'
import { ENGINES } from '../types.ts'
import type { Analysis, Clip, Report } from '../types.ts'
import { $, choices, Plate } from './dom.ts'
import { AMBER, drawCrank, drawPlayhead, drawRpm, drawScope, drawSpectrogram, drawTachFace, drawTachHand, paintSpectrogram, rpmText, STEEL, tachMax, timeAt } from './draw.ts'

export interface Take {
  clip: Clip
  analysis: Analysis
  report: Report
}

export const still = matchMedia('(prefers-reduced-motion: reduce)')
/** 針が新しい値に寄る速さ（秒）。実物の回転計の針と同じくらい、わずかに遅れて付いていく */
const LAG = 0.05
/** オシロスコープの横幅。1 目盛りを切りのいい時間にする */
const SPANS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1]

/** 時刻 t の値を、前後から補って読む。追えなかった所は 0 */
export function valueAt(values: Float32Array, hop: number, t: number): number {
  const i = Math.min(values.length - 1, Math.max(0, t / hop))
  const k = Math.floor(i)
  const [a, b] = [values[k] ?? 0, values[k + 1] ?? 0]
  return a && b ? a + (b - a) * (i - k) : a || b
}

export const missTimes = (report: Report) => report.strikes.filter(s => s.miss).map(s => s.t)

/** 再生位置に合わせて、回転計・グラフ・クランク円・波形をいっしょに動かす。聞く音が Before と After で入れ替わると onslot を呼ぶ */
export function mountCockpit(player: Player, onslot: () => void) {
  let takes: Record<Slot, Take | null> = { now: null, base: null }
  let image: { of: Analysis; canvas: HTMLCanvasElement } | null = null
  /** オシロスコープの縦の倍率。波形が枠を出るか、半分より小さくなったら切り替える */
  let gain = 1
  let max = 6000
  let span = 0.5
  let needle = 0
  let last = 0
  let frame = 0

  const take = () => takes[player.slot]
  const kick = () => (frame ||= requestAnimationFrame(tick))
  const face = new Plate($('face'), () => backdrop())
  const chart = new Plate($('curve'), () => backdrop())
  const [hand, head, crank, scope] = ['hand', 'playhead', 'crank', 'scope'].map(id => new Plate($(id), kick))
  const slider = $('chart')
  const timeText = $('time')
  const formula = $('formula')

  /** 回転数とスペクトログラムは、時間軸をそろえて上下に並べる */
  const boxes = (w: number, h: number) => {
    const upper = Math.round(h * 0.55)
    return { rpm: { x: 0, y: 0, w, h: upper }, spectrogram: { x: 0, y: upper + 8, w, h: h - upper - 8 } }
  }

  /** 再生しても変わらない部分 */
  function backdrop(): void {
    const t = take()
    if (!t) return
    const { analysis, report } = t
    if (image?.of !== analysis) image = { of: analysis, canvas: paintSpectrogram(analysis.spectrogram) }
    const { canvas } = image
    face.paint((ctx, w) => drawTachFace(ctx, w / 2, w / 2, w / 2, max))
    chart.paint((ctx, w, h) => {
      const box = boxes(w, h)
      const curves = [{ rpm: report.rpm, hop: report.hop, color: player.slot === 'base' ? STEEL : AMBER }]
      drawRpm(ctx, box.rpm, { curves, duration: analysis.duration, max, idle: report.idle, peak: report.peak, bangs: report.bangs, misses: missTimes(report) })
      drawSpectrogram(ctx, box.spectrogram, canvas, analysis.spectrogram)
    })
    kick()
  }

  function tick(clock: number): void {
    frame = 0
    const t = take()
    if (!t) return
    const { clip, analysis, report } = t
    const at = player.time
    const rpm = valueAt(report.rpm, report.hop, at)
    const elapsed = Math.min(0.1, (clock - last) / 1000)
    last = clock
    // 追えていない所では、それらしい値を見せずに針を落とす
    needle = !rpm || !needle || still.matches ? rpm : needle + (rpm - needle) * (1 - Math.exp(-elapsed / LAG))
    const settled = Math.abs(needle - rpm) < 2
    if (settled) needle = rpm

    hand.paint((ctx, w) => drawTachHand(ctx, w / 2, w / 2, w / 2, max, { rpm: needle, peak: report.peak?.rpm ?? null, live: player.playing }))
    head.paint((ctx, w, h) => drawPlayhead(ctx, { x: 0, y: 0, w, h }, analysis.duration, at))
    crank.paint((ctx, w) => drawCrank(ctx, w / 2, w / 2, w / 2, { ...report, stroke: report.engine.stroke, now: at || player.playing ? at : null }))

    // 直前の爆発を中央に合わせると、本物のオシロスコープの同期と同じで、波形が流れずに止まって見える
    const cycles = rpm / (report.engine.stroke === 4 ? 120 : 60)
    if (cycles && (span < 2.5 / cycles || span > 8 / cycles)) span = SPANS.find(s => s >= 4 / cycles) ?? 1
    const trigger = report.strikes.findLast(s => s.t <= at)
    const center = trigger && at - trigger.t < span / 2 ? trigger.t : at
    const seen = clip.pcm.subarray(Math.max(0, (center - span / 2) * clip.rate), (center + span / 2) * clip.rate).reduce((m, v) => Math.max(m, Math.abs(v)), 1e-3)
    if (seen * gain > 1 || seen * gain < 0.45) gain = 0.8 / seen
    scope.paint((ctx, w, h) => drawScope(ctx, { x: 0, y: 0, w, h }, { ...clip, t: center, span, gain, strikes: report.strikes }))

    const { kind, stroke } = report.engine
    const { cylinders } = ENGINES.find(e => e.kind === kind)!
    const fire = valueAt(report.fire, report.hop, at)
    timeText.textContent = `${at.toFixed(1)} / ${analysis.duration.toFixed(1)} 秒`
    formula.textContent = fire ? `爆発 ${fire.toFixed(1)} 回/秒 × ${stroke === 4 ? 120 : 60} ÷ ${cylinders} 気筒 = ${rpmText(rpm)} rpm` : analysis.clipping === 'heavy' ? '音割れがひどいので、回転数の判定を保留しています。' : 'ここでは爆発の周期を追えていません。'
    slider.ariaValueNow = at.toFixed(1)
    slider.ariaValueText = `${at.toFixed(1)} 秒、${rpm ? `${rpmText(rpm)} rpm` : '回転数は不明'}`
    if (player.playing || !settled) kick()
  }

  const play = $<HTMLButtonElement>('play')
  const icon = play.querySelector('path')!
  play.onclick = () => (player.playing ? player.pause() : player.play())
  /** 比べる章にある、聞き比べのボタン */
  const listen = (['base', 'now'] as const).map(slot => ({ slot, button: $(`hear-${slot}`) }))
  for (const { slot, button } of listen) button.onclick = () => (player.playing && player.slot === slot ? player.pause() : player.play(slot))

  /** 聞く音か、その中身が変わったとき */
  function refresh(): void {
    const t = take()
    if (!t) return
    const { report, analysis } = t
    max = tachMax(report.peak?.rpm ?? report.rpm.reduce((m, v) => Math.max(m, v), 0))
    slider.ariaValueMax = analysis.duration.toFixed(1)
    backdrop()
  }

  let slot: Slot = 'now'
  player.onchange = () => {
    play.ariaLabel = player.playing ? '一時停止' : '再生'
    icon.setAttribute('d', player.playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4v16l13-8z')
    if (slot !== player.slot) {
      slot = player.slot
      refresh()
      onslot()
    }
    for (const { slot, button } of listen) button.ariaPressed = String(player.playing && player.slot === slot)
    drawSlots()
    kick()
  }
  function drawSlots(): void {
    const box = $('slots')
    box.hidden = !takes.base
    if (!takes.base) return
    choices(box, 'slot', [{ value: 'base', label: 'Before' }, { value: 'now', label: 'After' }], player.slot, (value: Slot) => player.play(value))
  }

  const seek = (t: number) => {
    player.seek(t)
    kick()
  }
  const point = (e: PointerEvent) => {
    const { left, width } = slider.getBoundingClientRect()
    seek(timeAt({ x: 0, y: 0, w: width, h: 0 }, player.duration, e.clientX - left))
  }
  slider.onpointerdown = e => {
    if (e.button) return
    slider.setPointerCapture(e.pointerId)
    point(e)
  }
  slider.onpointermove = e => slider.hasPointerCapture(e.pointerId) && point(e)
  slider.onkeydown = e => {
    const to = { ArrowLeft: player.time - 0.5, ArrowRight: player.time + 0.5, Home: 0, End: player.duration }[e.key]
    if (to !== undefined) seek(to)
    else if (e.key === ' ') play.click()
    else return
    e.preventDefault()
  }

  return {
    /** base は、比べる相手があるときだけ渡す */
    show(now: Take, base: Take | null): void {
      takes = { now, base }
      refresh()
      player.onchange()
    },
  }
}
