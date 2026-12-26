import { FREQ_MAX, FREQ_MIN } from '../types.ts'
import type { Spectrogram, Strike } from '../types.ts'
import { AMBER, CARBON, DIM, INK, LINE, PANEL, RED, countUntil, crisp, font, line, rpmText, write } from './draw-base.ts'
import type { Box, Ctx } from './draw-base.ts'

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** 目盛りの文字。横幅だけで決めるので、縦に並べた図どうしで大きさと左の余白がそろう */
const textSize = (box: Box) => Math.round(clamp(9 + box.w / 220, 10, 18))

/** 時間の図の左端と右端。左には「10,000」が入る幅を空ける */
function timeSpan(box: Box): [number, number] {
  const fs = textSize(box)
  return [Math.round(box.x + fs * 3.5 + 8), Math.round(box.x + box.w - fs * 0.9)]
}

export function timeX(box: Box, duration: number, t: number): number {
  const [x0, x1] = timeSpan(box)
  return x0 + (t / (duration || 1)) * (x1 - x0)
}

/** timeX の逆。図の外は両端の時刻にする */
export function timeAt(box: Box, duration: number, x: number): number {
  const [x0, x1] = timeSpan(box)
  return clamp((x - x0) / (x1 - x0), 0, 1) * duration
}

export function drawPlayhead(ctx: Ctx, box: Box, duration: number, t: number) {
  const x = Math.round(timeX(box, duration, t))
  // 明るいスペクトログラムの上でも見えるように、両脇を地の色で抜く
  ctx.fillStyle = CARBON
  ctx.fillRect(x - 1, box.y, 3, box.h)
  ctx.fillStyle = INK
  ctx.fillRect(x, box.y, 1, box.h)
}

/** 抜けの印。クランク円と同じく、中を抜いた赤い枠にする */
function missMark(ctx: Ctx, x: number, y: number, w: number, h: number) {
  ctx.strokeStyle = RED
  ctx.lineWidth = 1
  ctx.strokeRect(Math.round(x - w / 2) + 0.5, Math.round(y - h / 2) + 0.5, Math.round(w) - 1, Math.round(h) - 1)
}

export function drawRpm(
  ctx: Ctx,
  box: Box,
  s: {
    curves: { rpm: Float32Array; hop: number; color: string }[]
    duration: number
    max: number
    idle: { from: number; to: number; rpm: number } | null
    peak: { t: number; rpm: number } | null
    bangs: { t: number }[]
    misses: number[]
  },
) {
  const fs = textSize(box)
  const [x0, x1] = timeSpan(box)
  const xAt = (t: number) => timeX(box, s.duration, t)
  const lanes = [
    { name: '抜け', times: s.misses, miss: true },
    { name: '破裂音', times: s.bangs.map(b => b.t), miss: false },
  ].filter(l => l.times.length)
  const lane = Math.round(fs * 1.25)
  const top = Math.round(box.y + fs * 1.7)
  const floor = Math.round(box.y + box.h - fs * 1.6)
  // 「0」と列の名前が重ならないよう、列の上を少し空ける
  const zero = floor - (lanes.length && lanes.length * lane + Math.round(fs * 0.55))
  const yAt = (rpm: number) => zero - (rpm / s.max) * (zero - top)

  ctx.fillStyle = PANEL
  ctx.fillRect(x0, box.y, x1 - x0, floor - box.y)
  write(ctx, 'rpm', x0 - 8, box.y + fs * 0.55, fs, DIM, 'right')
  const step = [1000, 2000, 5000, 10000].find(v => (v / s.max) * (zero - top) >= fs * (v < 5000 ? 2.4 : 1.2)) ?? Infinity
  for (let rpm = 0; rpm <= s.max; rpm += step) {
    line(ctx, x0, crisp(yAt(rpm)), x1, crisp(yAt(rpm)), rpm ? LINE : DIM)
    write(ctx, rpm.toLocaleString('en-US'), x0 - 8, yAt(rpm), fs, DIM, 'right')
  }
  const beat = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20].find(v => (v / s.duration) * (x1 - x0) >= fs * 4) ?? 60
  for (let i = 0; i * beat <= s.duration; i++) {
    const x = crisp(xAt(i * beat))
    if (i) line(ctx, x, box.y, x, floor, LINE)
    if (i) write(ctx, String(+(i * beat).toFixed(1)), x, floor + fs, fs, DIM)
    else write(ctx, '0 秒', x - fs * 0.3, floor + fs, fs, DIM, 'left')
  }

  lanes.forEach(({ name, times, miss }, i) => {
    const y = floor - (lanes.length - i - 0.5) * lane
    write(ctx, name, x0 - 8, y, fs, DIM, 'right')
    ctx.fillStyle = RED
    for (const t of times) {
      const x = xAt(t)
      if (miss) missMark(ctx, x, y, fs * 0.4, fs * 0.8)
      else {
        ctx.beginPath()
        ctx.moveTo(x, y - fs * 0.4)
        ctx.lineTo(x + fs * 0.4, y + fs * 0.4)
        ctx.lineTo(x - fs * 0.4, y + fs * 0.4)
        ctx.closePath()
        // 続けて鳴った印が 1 つの塊に見えないよう、地の色で縁を抜く
        ctx.strokeStyle = PANEL
        ctx.lineWidth = 2
        ctx.stroke()
        ctx.fill()
      }
    }
  })

  // 名札は、曲線にもほかの名札にも重ならない所へ置く。候補が全部ふさがっていれば書かない
  const tags: { text: string; x: number; y: number; w: number; color: string }[] = []
  const high = fs * 0.9
  const clear = (x: number, y: number, w: number) =>
    y - high / 2 >= box.y + 1 &&
    y + high / 2 < zero &&
    !tags.some(o => x < o.x + o.w + fs * 0.5 && o.x < x + w + fs * 0.5 && Math.abs(y - o.y) < high + 2) &&
    !s.curves.some(({ rpm, hop }) => {
      const last = Math.min(rpm.length - 1, Math.ceil(timeAt(box, s.duration, x + w + 3) / hop))
      for (let i = Math.max(0, Math.floor(timeAt(box, s.duration, x - 3) / hop - 1)); i <= last; i++) {
        if (!rpm[i]) continue
        const a = yAt(rpm[i])
        const b = yAt(rpm[i + 1] || rpm[i])
        if (Math.min(a, b) < y + high / 2 + 3 && Math.max(a, b) > y - high / 2 - 3) return true
      }
      return false
    })
  const tag = (text: string, color: string, spots: (w: number) => number[][]) => {
    ctx.font = font(fs)
    const w = ctx.measureText(text).width
    const spot = spots(w).map(([x, y]) => [clamp(x, x0 + 4, x1 - w - 4), y]).find(([x, y]) => clear(x, y, w))
    if (spot) tags.push({ text, x: spot[0], y: spot[1], w, color })
    return !!spot
  }
  const peak = s.peak && { x: xAt(s.peak.t), y: yAt(s.peak.rpm) }
  if (s.peak && peak)
    tag(`最高 ${rpmText(s.peak.rpm)}`, INK, w => [
      [peak.x - w / 2, peak.y - fs * 1.05],
      [peak.x + fs * 0.7, peak.y - fs * 0.5],
      [peak.x - fs * 0.7 - w, peak.y - fs * 0.5],
      [peak.x - w / 2, box.y + fs * 0.6],
    ])
  const main = s.curves.at(-1)
  let bracket: { a: number; b: number; y: number } | null = null
  if (s.idle && main) {
    const calm = yAt(main.rpm.subarray(Math.floor(s.idle.from / main.hop), Math.ceil(s.idle.to / main.hop)).reduce((m, v) => Math.max(m, v), 0))
    const [a, b, y] = [crisp(xAt(s.idle.from)), crisp(xAt(s.idle.to)), crisp(calm - fs * 0.9)]
    // かっこの上、だめなら曲線の下、それもだめなら上へずらしていく
    const rows = [y - fs * 0.85, (calm + zero) / 2 + 1, y - fs * 1.6, y - fs * 2.4]
    const spots = (w: number) => rows.flatMap(row => [(a + b - w) / 2, b - w, a].map(x => [x, row]))
    const rpm = rpmText(s.idle.rpm)
    if (tag(`アイドリング ${rpm}`, DIM, spots) || tag(rpm, DIM, spots)) bracket = { a, b, y }
  }
  ctx.fillStyle = PANEL
  for (const t of tags) ctx.fillRect(t.x - 3, t.y - high / 2 - 1, t.w + 6, high + 2)

  ctx.save()
  ctx.beginPath()
  ctx.rect(x0, box.y, x1 - x0, floor - box.y)
  ctx.clip()
  ctx.lineWidth = Math.max(2, fs / 7)
  ctx.lineJoin = ctx.lineCap = 'round'
  for (const { rpm, hop, color } of s.curves) {
    ctx.strokeStyle = color
    ctx.beginPath()
    for (let i = 0; i < rpm.length; i++) {
      if (!rpm[i]) continue
      const x = xAt(i * hop)
      const y = yAt(rpm[i])
      // 読みが 1 点だけでも見えるように、書き出しを 1px 手前からにする
      if (!rpm[i - 1]) ctx.moveTo(x - 1, y)
      ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  ctx.restore()

  if (bracket) {
    ctx.strokeStyle = DIM
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(bracket.a, bracket.y + fs * 0.4)
    ctx.lineTo(bracket.a, bracket.y)
    ctx.lineTo(bracket.b, bracket.y)
    ctx.lineTo(bracket.b, bracket.y + fs * 0.4)
    ctx.stroke()
  }
  if (peak) {
    ctx.beginPath()
    ctx.arc(peak.x, peak.y, fs * 0.32, 0, 2 * Math.PI)
    ctx.fillStyle = PANEL
    ctx.fill()
    ctx.strokeStyle = INK
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
  for (const t of tags) write(ctx, t.text, t.x, t.y, fs, t.color, 'left')
}

/** 強さ 0〜1 の色。carbon → 焦げ茶 → amber → 淡い黄白 */
const RAMP = [
  [0, 10, 12, 15],
  [0.3, 28, 18, 13],
  [0.55, 104, 45, 12],
  [0.8, 249, 115, 22],
  [1, 255, 241, 206],
]

export function paintSpectrogram(s: Spectrogram): HTMLCanvasElement {
  const palette = Uint32Array.from({ length: 256 }, (_, v) => {
    const k = RAMP.findIndex(([at]) => at >= v / 255) || 1
    const [a, b] = [RAMP[k - 1], RAMP[k]]
    const f = (v / 255 - a[0]) / (b[0] - a[0])
    const [red, green, blue] = [1, 2, 3].map(i => Math.round(a[i] + (b[i] - a[i]) * f))
    return (255 << 24) | (blue << 16) | (green << 8) | red
  })
  const canvas = document.createElement('canvas')
  canvas.width = s.cols
  canvas.height = s.rows
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(s.cols, s.rows)
  const pixels = new Uint32Array(image.data.buffer)
  for (let c = 0; c < s.cols; c++) for (let r = 0; r < s.rows; r++) pixels[(s.rows - 1 - r) * s.cols + c] = palette[s.level[c * s.rows + r]]
  ctx.putImageData(image, 0, 0)
  return canvas
}

/** 対数の周波数軸の目盛り。at は 0（20 Hz）〜1（8,000 Hz）。gap より近づく数字は、大事な順に残して省く */
function hzMarks(gap: number): { text: string; at: number }[] {
  const marks: { text: string; at: number }[] = []
  for (const hz of [1000, 100, 5000, 200, 500, 2000, 50]) {
    const at = hzAt(hz)
    if (marks.every(m => Math.abs(m.at - at) >= gap)) marks.push({ text: hz < 1000 ? String(hz) : `${hz / 1000}k`, at })
  }
  return marks
}
const hzAt = (hz: number) => Math.log(hz / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN)

export function drawSpectrogram(ctx: Ctx, box: Box, image: CanvasImageSource, s: Spectrogram) {
  const fs = textSize(box)
  const [x0, x1] = timeSpan(box)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, x0, box.y, x1 - x0, box.h)
  for (const { text, at } of hzMarks((fs * 1.3) / box.h)) {
    // 行 0 と最後の行の「中心」が 20 Hz と 8,000 Hz
    const y = box.y + box.h * (1 - (0.5 + at * (s.rows - 1)) / s.rows)
    if (y < box.y + fs * 0.55) continue
    line(ctx, x0 - 5, crisp(y), x0, crisp(y), DIM)
    write(ctx, text, x0 - 8, y, fs, DIM, 'right')
  }
  write(ctx, 'Hz', x0 - 8, box.y + box.h - fs * 0.4, fs, DIM, 'right')
}

export function drawSpectrum(ctx: Ctx, box: Box, s: { curves: { db: Float32Array; color: string }[] }) {
  const fs = textSize(box)
  const x0 = Math.round(box.x + fs * 2.4 + 8)
  const x1 = Math.round(box.x + box.w - fs * 0.9)
  const top = Math.round(box.y + fs * 1.7)
  const floor = Math.round(box.y + box.h - fs * 1.6)
  const xAt = (hz: number) => x0 + hzAt(hz) * (x1 - x0)

  ctx.fillStyle = PANEL
  ctx.fillRect(x0, box.y, x1 - x0, floor - box.y)
  for (const db of [0, -20, -40, -60]) {
    const y = top + (db / -60) * (floor - top)
    line(ctx, x0, crisp(y), x1, crisp(y), db > -60 ? LINE : DIM)
    write(ctx, db ? `−${-db}` : '0 dB', x0 - 8, y, fs, DIM, 'right')
  }
  const edges = [20, 120, 400, 2000, 8000]
  edges.forEach((hz, i) => {
    const x = crisp(xAt(hz))
    if (i && i < 4) line(ctx, x, box.y, x, floor, LINE)
    if (!i) return write(ctx, '20 Hz', x - fs * 0.65, floor + fs, fs, DIM, 'left')
    write(ctx, hz < 1000 ? String(hz) : `${hz / 1000}k`, x, floor + fs, fs, DIM)
    write(ctx, ['重低音', '中低音', '中高音', '高音'][i - 1], (xAt(edges[i - 1]) + xAt(hz)) / 2, box.y + fs * 0.85, fs, DIM)
  })

  ctx.save()
  ctx.beginPath()
  ctx.rect(x0, box.y, x1 - x0, floor - box.y)
  ctx.clip()
  ctx.lineWidth = Math.max(2, fs / 7)
  ctx.lineJoin = 'round'
  for (const { db, color } of s.curves) {
    ctx.strokeStyle = color
    ctx.beginPath()
    for (let i = 0; i < db.length; i++) ctx.lineTo(x0 + (i / (db.length - 1)) * (x1 - x0), top + (db[i] / -60) * (floor - top))
    ctx.stroke()
  }
  ctx.restore()
}

export function drawScope(ctx: Ctx, box: Box, s: { pcm: Float32Array; rate: number; t: number; span: number; gain: number; strikes: Strike[] }) {
  const fs = textSize(box)
  const top = Math.round(box.y + fs)
  const floor = Math.round(box.y + box.h - fs * 1.6)
  const middle = (top + floor) / 2
  const right = box.x + box.w

  ctx.fillStyle = PANEL
  ctx.fillRect(box.x, box.y, box.w, floor - box.y)
  line(ctx, box.x, crisp(top), right, crisp(top), LINE)
  const division = box.w / 10
  for (let i = 1; i < 10; i++) line(ctx, crisp(box.x + i * division), top, crisp(box.x + i * division), floor, i === 5 ? DIM : LINE)
  const rows = clamp(Math.round((floor - top) / division / 2), 1, 4)
  for (let i = 1 - rows; i < rows; i++) {
    const y = crisp(middle + (i * (floor - top)) / 2 / rows)
    line(ctx, box.x, y, right, y, i ? LINE : DIM)
  }
  ctx.beginPath()
  for (let i = 1; i < 50; i++) {
    const x = crisp(box.x + (i * division) / 5)
    ctx.moveTo(x, middle - 2.5)
    ctx.lineTo(x, middle + 2.5)
  }
  ctx.strokeStyle = DIM
  ctx.stroke()
  write(ctx, `1 目盛 ${+(s.span * 100).toPrecision(3)} ms`, right - 2, floor + fs, fs, DIM, 'right')

  const start = (s.t - s.span / 2) * s.rate
  const per = (s.span * s.rate) / box.w
  const yAt = (v: number) => middle - clamp(v * s.gain, -1, 1) * ((floor - top) / 2 - 1)
  ctx.beginPath()
  if (per > 2) {
    // 1px ごとの山と谷を結んだ帯を塗る。折れ線で上下に往復させると、塗りが何倍も重い
    const lows: number[][] = []
    for (let px = 0; px <= box.w; px++) {
      const end = Math.min(s.pcm.length, start + (px + 0.5) * per)
      let lo = Infinity
      let hi = -Infinity
      for (let i = Math.max(0, Math.floor(start + (px - 0.5) * per)); i < end; i++) {
        if (s.pcm[i] < lo) lo = s.pcm[i]
        if (s.pcm[i] > hi) hi = s.pcm[i]
      }
      if (lo > hi) continue
      ctx.lineTo(box.x + px, yAt(hi) - 0.6)
      lows.push([box.x + px, yAt(lo) + 0.6])
    }
    for (const [x, y] of lows.reverse()) ctx.lineTo(x, y)
    ctx.fillStyle = AMBER
    ctx.fill()
  } else {
    for (let i = Math.max(0, Math.ceil(start)); i < Math.min(s.pcm.length, start + box.w * per); i++) ctx.lineTo(box.x + (i - start) / per, yAt(s.pcm[i]))
    ctx.strokeStyle = AMBER
    ctx.lineWidth = 1.2
    ctx.lineJoin = 'bevel'
    ctx.stroke()
    ctx.lineJoin = 'miter'
  }

  ctx.fillStyle = INK
  for (let i = countUntil(s.strikes, s.t + s.span / 2) - 1; i >= 0 && s.strikes[i].t > s.t - s.span / 2; i--) {
    const x = box.x + ((s.strikes[i].t - s.t) / s.span + 0.5) * box.w
    if (s.strikes[i].miss) missMark(ctx, x, box.y + fs * 0.5, fs * 0.4, fs * 0.7)
    else ctx.fillRect(x - 0.75, box.y + fs * 0.15, 1.5, fs * 0.7)
  }
}

export function drawLiveSpectrum(ctx: Ctx, box: Box, bins: Uint8Array, rate: number) {
  const fs = textSize(box)
  const floor = Math.round(box.y + box.h - fs * 1.6)
  // 棒の太さがそろって見えるよう、6px 刻みに置く
  const count = Math.floor(box.w / 6)
  const wide = count * 6
  ctx.fillStyle = PANEL
  ctx.fillRect(box.x, box.y, wide, floor - box.y)
  for (const { text, at } of hzMarks((fs * 2.4) / wide)) {
    const x = crisp(box.x + at * wide)
    line(ctx, x, box.y, x, floor, LINE)
    write(ctx, text, x, floor + fs, fs, DIM)
  }
  write(ctx, 'Hz', box.x + box.w - 2, floor + fs, fs, DIM, 'right')

  const binAt = (k: number) => (FREQ_MIN * (FREQ_MAX / FREQ_MIN) ** (k / count) * 2 * bins.length) / rate
  for (let k = 0; k < count; k++) {
    // 低音側は 1 本の棒にビンが 1 つも入らないので、棒の中心の値を隣どうしから補う
    const center = binAt(k + 0.5)
    const i = Math.floor(center)
    let level = bins[i] + (bins[i + 1] - bins[i]) * (center - i)
    for (let j = Math.ceil(binAt(k)); j < binAt(k + 1); j++) level = Math.max(level, bins[j])
    // 全部を amber で塗ると画面が橙の壁になるので、棒は沈めて頭だけ光らせる。無音でも頭の列は残る
    const high = 2 + (level / 255) * (floor - box.y - 2)
    ctx.fillStyle = LINE
    ctx.fillRect(box.x + k * 6 + 1, floor - high, 4, high)
    ctx.fillStyle = AMBER
    ctx.fillRect(box.x + k * 6 + 1, floor - high, 4, 2)
  }
}
