import type { Strike } from '../types.ts'

/** 計器の色。画面もカルテも、この 9 色だけを使う */
export const CARBON = '#0a0c0f'
export const PANEL = '#12161b'
export const LINE = '#262d35'
export const DIM = '#8f969f'
export const INK = '#ece8df'
export const AMBER = '#f97316'
export const RED = '#ef4444'
export const GREEN = '#10b981'
export const STEEL = '#5b9bd5'

export type Ctx = CanvasRenderingContext2D
export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** B612 の数字は太さによらず同じ字幅（0.65em）なので、指定なしで桁がそろう */
export const font = (size: number, weight: 400 | 700 = 400) => `${weight} ${size}px B612, "BIZ UDPGothic", "Hiragino Sans", "Noto Sans JP", sans-serif`

/** 計器に出す回転数。測定の細かさに合わせて 10 rpm 刻みに丸める */
export const rpmText = (rpm: number) => (Math.round(rpm / 10) * 10).toLocaleString('en-US')

/** B612 の数字の高さ（em） */
export const CAP = 0.766

/** 数字の高さのまんなかが y に来るように書く */
export function write(ctx: Ctx, text: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign = 'center', weight: 400 | 700 = 400) {
  ctx.font = font(size, weight)
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(text, x, y + (size * CAP) / 2)
}

export function line(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, color: string, width = 1) {
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.beginPath()
  ctx.moveTo(x0, y0)
  ctx.lineTo(x1, y1)
  ctx.stroke()
}

/** 1px の線がにじまない位置 */
export const crisp = (v: number) => Math.round(v - 0.5) + 0.5

/** t 秒までに鳴った数。strikes は時刻順 */
export function countUntil(strikes: Strike[], t: number): number {
  let lo = 0
  let hi = strikes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (strikes[mid].t <= t) lo = mid + 1
    else hi = mid
  }
  return lo
}
