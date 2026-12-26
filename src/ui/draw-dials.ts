import type { Strike } from '../types.ts'
import { AMBER, CAP, CARBON, DIM, INK, LINE, PANEL, RED, countUntil, font, line, rpmText, write } from './draw-base.ts'
import type { Ctx } from './draw-base.ts'

const TURN = 2 * Math.PI

/** 細線の太さ。カルテの大きな文字盤で痩せて見えないように、半径に合わせて太らせる */
const hair = (r: number) => Math.max(1, r * 0.005)

function ring(ctx: Ctx, cx: number, cy: number, r: number, color: string, width: number) {
  ctx.beginPath()
  // 隠れた画面では大きさ 0 で呼ばれる。負の半径は例外になる
  ctx.arc(cx, cy, Math.max(0, r), 0, TURN)
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.stroke()
}

function dial(ctx: Ctx, cx: number, cy: number, r: number) {
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, TURN)
  ctx.fillStyle = PANEL
  ctx.fill()
  ring(ctx, cx, cy, r - hair(r) / 2, LINE, hair(r))
}

/** 角度 a の方向へ、半径 from から to までの線を path に足す */
function ray(ctx: Ctx, cx: number, cy: number, a: number, from: number, to: number) {
  const c = Math.cos(a)
  const s = Math.sin(a)
  ctx.moveTo(cx + c * from, cy + s * from)
  ctx.lineTo(cx + c * to, cy + s * to)
}

/** 針が上のほうで止まり、かつ赤い帯（最後の 1,000）に入らない目盛りの上限 */
export const tachMax = (peakRpm: number) => Math.min(16000, Math.max(6000, (Math.ceil(peakRpm / 1000) + 1) * 1000))

/** 左下から時計回りに 270° */
const tachAngle = (rpm: number, max: number) => Math.PI * (0.75 + 1.5 * Math.min(1, Math.max(0, rpm / max)))

export function drawTachFace(ctx: Ctx, cx: number, cy: number, r: number, max: number) {
  dial(ctx, cx, cy, r)
  const outer = r * 0.93
  const inner = r * 0.805

  const fine = (outer * 1.5 * Math.PI * 100) / max >= 5 ? 100 : 250
  const ticks = (step: number, first: number, from: number, width: number, color: string) => {
    ctx.beginPath()
    for (let rpm = first; rpm <= max; rpm += step) ray(ctx, cx, cy, tachAngle(rpm, max), r * from, outer)
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(1, r * width)
    ctx.stroke()
  }
  ticks(fine, 0, 0.88, 0.0075, DIM)
  ctx.beginPath()
  ctx.arc(cx, cy, r * 0.905, tachAngle(max - 1000, max), tachAngle(max, max))
  ctx.strokeStyle = RED
  ctx.lineWidth = r * 0.05
  ctx.stroke()
  ticks(fine, max - 1000, 0.88, 0.0075, PANEL)
  ticks(500, 0, 0.85, 0.014, INK)
  ticks(1000, 0, 0.805, 0.026, INK)

  // 数字は、目盛りの先からの空きがどの向きでも同じに見えるよう、楕円と長方形の中間の形とみなして中心を寄せる
  const size = Math.max(10, Math.min(r * 0.19, (0.62 * 0.7 * r * 1.5 * Math.PI * 1000) / max))
  ctx.font = font(size, 700)
  ctx.fillStyle = INK
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  for (let n = 0; n <= max / 1000; n++) {
    const a = tachAngle(n * 1000, max)
    const { actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = ctx.measureText(String(n))
    const high = (size * CAP) / 2
    const at = inner - r * 0.045 - (Math.abs((Math.cos(a) * (left + right)) / 2) ** 1.4 + Math.abs(Math.sin(a) * high) ** 1.4) ** (1 / 1.4)
    ctx.fillText(String(n), cx + Math.cos(a) * at + (left - right) / 2, cy + Math.sin(a) * at + high)
  }
  write(ctx, '×1000 rpm', cx, cy - r * 0.36, Math.max(10, r * 0.075), DIM)

  const figure = readout(r, max)
  ctx.fillStyle = CARBON
  ctx.fillRect(cx - figure.half, cy + r * 0.62, figure.half * 2, r * 0.22)
}

/** 回転数の窓。桁の位置が動かないよう、上限の桁数ぶんの幅をとって右詰めにする */
function readout(r: number, max: number) {
  const size = r * 0.185
  const field = size * (max >= 10000 ? 3.5 : 2.85)
  return { size, field, half: field / 2 + r * 0.05 }
}

/** 角度 a を向いた左右対称の板。shape は、半径を 1 とした [中心からの距離, 半分の幅] を先から順に並べたもの */
function blade(ctx: Ctx, cx: number, cy: number, r: number, a: number, color: string, shape: number[][]) {
  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate(a)
  ctx.beginPath()
  for (const [x, y] of [...shape, ...shape.map(([x, y]) => [x, -y]).reverse()]) ctx.lineTo(x * r, y * r)
  ctx.fillStyle = color
  ctx.fill()
  ctx.restore()
}

/** live が false（停止中）のときは、窓の数字を沈める */
export function drawTachHand(ctx: Ctx, cx: number, cy: number, r: number, max: number, s: { rpm: number; peak: number | null; live: boolean }) {
  if (s.peak) blade(ctx, cx, cy, r, tachAngle(s.peak, max), RED, [[0.995, 0.045], [0.925, 0.009], [0.79, 0.009]])
  blade(ctx, cx, cy, r, tachAngle(s.rpm, max), AMBER, [[0.88, 0.007], [0, 0.026], [0, 0.036], [-0.26, 0.036]])
  ctx.beginPath()
  ctx.arc(cx, cy, r * 0.09, 0, TURN)
  ctx.fillStyle = CARBON
  ctx.fill()
  ctx.beginPath()
  ctx.arc(cx, cy, r * 0.072, 0, TURN)
  ctx.fillStyle = LINE
  ctx.fill()

  const { size, field } = readout(r, max)
  const y = cy + r * 0.73
  if (s.rpm) write(ctx, rpmText(s.rpm), cx + field / 2, y, size, s.live ? INK : DIM, 'right', 700)
  else write(ctx, '—', cx, y, size, DIM)
}

/** now を渡すと、直前 0.05 秒に鳴った爆発を amber で強める。高回転では 1 コマに何発も入るので、1 発だけ光らせるとちらつく */
const FRESH = 0.05

export function drawCrank(ctx: Ctx, cx: number, cy: number, r: number, s: { strikes: Strike[]; gaps: number[]; stroke: 2 | 4; now: number | null }) {
  const cycle = s.stroke * 180
  const at = (turn: number) => (turn - 0.25) * TURN
  dial(ctx, cx, cy, r)

  const small = Math.max(10, r * 0.07)
  const edge = r * 0.875 - small * CAP
  for (const [count, length, width, color] of [
    [s.stroke === 4 && edge > 115 ? 144 : 72, 0.026, 0.0075, DIM],
    [24, 0.042, 0.0075, DIM],
    [8, 0.06, 0.014, INK],
  ] as const) {
    ctx.beginPath()
    for (let i = 0; i < count; i++) ray(ctx, cx, cy, at(i / count), edge, edge + r * length)
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(1, r * width)
    ctx.stroke()
  }
  ring(ctx, cx, cy, edge, DIM, hair(r))
  for (let q = 0; q < 4; q++) {
    ctx.save()
    ctx.translate(cx + Math.cos(at(q / 4)) * (r * 0.965 - (small * CAP) / 2), cy + Math.sin(at(q / 4)) * (r * 0.965 - (small * CAP) / 2))
    // 目盛りの向きに沿わせる。下の数字だけは逆さにせず正立させる
    ctx.rotate([0, 0.25, 0, -0.25][q] * TURN)
    write(ctx, String((q * cycle) / 4), 0, 0, small, INK)
    ctx.restore()
  }

  const outer = edge - r * 0.02
  const inner = Math.max(38, r * 0.335)
  const rings = Math.max(1, Math.min(24, Math.floor((outer - inner) / 3.3)))
  const pitch = (outer - inner) / rings
  // 輪の線は 4 サイクルごと。全部の輪に引くと網目になって印が沈み、塗りも重い
  for (let k = 4; k < rings; k += 4) ring(ctx, cx, cy, outer - k * pitch, LINE, hair(r))

  // まんなかの円に間隔の数字を置く。どの数字も、自分の弧から同じだけ離す
  const figure = Math.max(10, r * 0.082)
  const hub = inner - r * 0.02
  ring(ctx, cx, cy, hub, DIM, hair(r))
  let from = 0
  for (const gap of s.gaps) {
    const a = at(from / cycle)
    line(ctx, cx + Math.cos(a) * (hub - r * 0.03), cy + Math.sin(a) * (hub - r * 0.03), cx + Math.cos(a) * edge, cy + Math.sin(a) * edge, DIM, hair(r))
    const c = Math.cos(at((from + gap / 2) / cycle))
    const n = Math.sin(at((from + gap / 2) / cycle))
    const text = `${Math.round(gap)}°`
    const wide = (text.length * 0.65 - 0.35) * figure * 0.5
    const high = figure * CAP * 0.5
    const reach = Math.abs(c) * wide + Math.abs(n) * high
    const away = s.gaps.length > 1 ? Math.sqrt(reach ** 2 + (hub - r * 0.045) ** 2 - wide ** 2 - high ** 2) - reach : 0
    write(ctx, text, cx + c * away, cy + n * away, figure, INK, 'center', 700)
    from += gap
  }
  // 角度を測れていなければ、印も打たない
  if (!s.gaps.length) return write(ctx, '—', cx, cy, figure, DIM)

  const end = s.now === null ? s.strikes.length : countUntil(s.strikes, s.now)
  const ink = new Path2D()
  const fresh = new Path2D()
  const miss = new Path2D()
  const rim = new Path2D()
  for (let i = end - 1; i >= 0; i--) {
    const strike = s.strikes[i]
    const back = s.strikes[end - 1].cycle - strike.cycle
    if (back >= rings) break
    const a = at(strike.angle)
    const c = Math.cos(a)
    const n = Math.sin(a)
    const radius = outer - (back + 0.5) * pitch
    const hot = s.now !== null && s.now - strike.t < FRESH
    const half = (strike.miss ? 1.2 : Math.min(1.8, Math.max(0.25, strike.amp)) * (hot && i === end - 1 ? 1.5 : 1)) * r * 0.0375
    const x = cx + c * radius
    const y = cy + n * radius
    if (strike.miss) {
      const high = pitch * 0.62
      miss.moveTo(x + n * half + c * high, y - c * half + n * high)
      miss.lineTo(x - n * half + c * high, y + c * half + n * high)
      miss.lineTo(x - n * half - c * high, y + c * half - n * high)
      miss.lineTo(x + n * half - c * high, y - c * half - n * high)
      miss.closePath()
    } else {
      const path = hot ? fresh : ink
      path.moveTo(x + n * half, y - c * half)
      path.lineTo(x - n * half, y + c * half)
    }
    if (hot) {
      const path = strike.miss ? miss : rim
      path.moveTo(cx + c * edge, cy + n * edge)
      path.lineTo(cx + c * (edge + r * 0.06), cy + n * (edge + r * 0.06))
    }
  }
  ctx.lineWidth = pitch * 0.68
  ctx.strokeStyle = INK
  ctx.stroke(ink)
  ctx.strokeStyle = AMBER
  ctx.stroke(fresh)
  ctx.lineWidth = Math.max(1.5, r * 0.012)
  ctx.stroke(rim)
  ctx.fillStyle = PANEL
  ctx.fill(miss)
  ctx.lineWidth = Math.max(1, r * 0.009)
  ctx.strokeStyle = RED
  ctx.stroke(miss)
}
