import { BANDS, shares } from '../compare.ts'
import { ENGINES, GRADE_NAME } from '../types.ts'
import type { Grade } from '../types.ts'
import type { Take } from './cockpit.ts'
import { line, write } from './draw-base.ts'
import { AMBER, CARBON, DIM, drawSpectrogram, drawTachFace, drawTachHand, font, GREEN, INK, LINE, paintSpectrogram, PANEL, RED, rpmText, tachMax } from './draw.ts'
import type { Ctx } from './draw.ts'

export const WIDE = 1600
export const HIGH = 900
const LEFT = 64
const RIGHT = WIDE - LEFT
/** 健康診断と音質の左端 */
const MIDDLE = 520

/** 状態の印。色が見分けられなくても、形で分かるようにする */
function mark(ctx: Ctx, x: number, y: number, r: number, grade: Grade): void {
  ctx.fillStyle = { good: GREEN, watch: AMBER, check: RED, none: DIM, hold: DIM }[grade]
  ctx.beginPath()
  if (grade === 'good') ctx.arc(x, y, r, 0, 2 * Math.PI)
  else if (grade === 'watch') for (const [dx, dy] of [[0, -r], [r, r], [-r, r]]) ctx.lineTo(x + dx, y + dy)
  else if (grade === 'check') ctx.rect(x - r, y - r, 2 * r, 2 * r)
  else ctx.rect(x - r, y - r / 5, 2 * r, (2 * r) / 5)
  ctx.fill()
}

function gauge(ctx: Ctx, x: number, y: number, w: number, score: number): void {
  for (const [from, to, color] of [[0, 50, RED], [50, 75, AMBER], [75, 100, GREEN]] as const) {
    ctx.fillStyle = color
    ctx.fillRect(x + (w * from) / 100, y, (w * (to - from)) / 100, 5)
  }
  for (let i = 0; i <= 10; i++) line(ctx, x + (w * i) / 10, y - 9, x + (w * i) / 10, y, DIM)
  const p = x + (w * score) / 100
  ctx.fillStyle = INK
  ctx.beginPath()
  for (const [dx, dy] of [[-10, -27], [10, -27], [2, -12], [2, 2], [-2, 2], [-2, -12]]) ctx.lineTo(p + dx, y + dy)
  ctx.fill()
}

/** 画像だけが人に渡っても、数値の当てにならない録音だと分かるようにする */
const CLIPPING = { none: '', some: '音割れしています。音質、高周波、破裂音の値は正確ではありません。', heavy: '音割れがひどいため判定を保留しました。マフラーから離れて録り直してください。' }

/** X に載せたときに見やすい 1600×900 の 1 枚。stance は、使えない用途の断り書き */
export function drawKarte(ctx: Ctx, { analysis, report }: Take, bike: string, at: Date, stance: string[]): void {
  ctx.fillStyle = CARBON
  ctx.fillRect(0, 0, WIDE, HIGH)

  const engine = analysis.clipping === 'heavy' ? '音割れのため判定保留' : analysis.guesses.length ? `${ENGINES.find(e => e.kind === report.engine.kind)!.name} ${report.engine.stroke}ストローク` : 'エンジンの爆発を聞き取れませんでした'
  const title = bike.trim() || engine
  ctx.font = font(56, 700)
  write(ctx, title, LEFT, 84, Math.min(56, (56 * 1000) / ctx.measureText(title).width), INK, 'left', 700)
  if (bike.trim()) write(ctx, engine, LEFT, 140, 26, INK, 'left')
  write(ctx, 'MotoSound Lab 診断カルテ', RIGHT, 70, 26, INK, 'right')
  write(ctx, at.toLocaleDateString('ja-JP', { dateStyle: 'long' }), RIGHT, 108, 22, DIM, 'right')
  const warning = CLIPPING[analysis.clipping]
  if (warning) {
    ctx.font = font(22, 700)
    const w = ctx.measureText(warning).width + 60
    ctx.strokeStyle = AMBER
    ctx.lineWidth = 2
    ctx.strokeRect(RIGHT - w, 130, w, 42)
    mark(ctx, RIGHT - w + 24, 151, 9, 'watch')
    write(ctx, warning, RIGHT - 16, 151, 22, INK, 'right', 700)
  }

  // 回転計。針と窓は最高回転。ふかしが無ければアイドリング
  const { idle, peak } = report
  const r = 196
  const cx = LEFT + r
  const cy = 180 + r
  const max = tachMax(peak?.rpm ?? idle?.rpm ?? 0)
  drawTachFace(ctx, cx, cy, r, max)
  drawTachHand(ctx, cx, cy, r, max, { rpm: peak?.rpm ?? idle?.rpm ?? 0, peak: peak?.rpm ?? null, live: true })
  const rows = [['最高回転', peak?.rpm], ['アイドリング', idle?.rpm]] as const
  rows.forEach(([name, rpm], i) => {
    const y = 644 + 84 * i
    write(ctx, name, LEFT, y, 24, DIM, 'left')
    write(ctx, 'rpm', cx + r, y + 8, 22, DIM, 'right')
    write(ctx, rpm ? rpmText(rpm) : '—', cx + r - 56, y, 52, INK, 'right', 700)
  })

  report.checks.forEach(({ id, name, grade, score, facts }, i) => {
    const y = 180 + 98 * i
    if (i) line(ctx, MIDDLE, y, RIGHT, y, LINE)
    write(ctx, name, MIDDLE, y + 34, 28, INK, 'left')
    const shown = [...new Set([facts[0], id === 'rev' ? facts.at(-1) : facts[1]])].filter(f => f !== undefined)
    write(ctx, shown.map(f => `${f.label} ${f.value}`).join('　'), MIDDLE, y + 72, 20, DIM, 'left')
    if (score !== null) {
      gauge(ctx, 1080, y + 54, 212, score)
      write(ctx, String(score), 1388, y + 46, 44, INK, 'right', 700)
    }
    mark(ctx, 1412, y + 47, 9, grade)
    write(ctx, GRADE_NAME[grade], 1432, y + 46, 26, INK, 'left')
  })

  write(ctx, report.voice.name, MIDDLE, 610, 28, INK, 'left', 700)
  BANDS.forEach(({ name }, i) => {
    const y = 656 + 42 * i
    const share = shares(analysis)?.[i]
    write(ctx, name, MIDDLE, y, 22, INK, 'left')
    ctx.fillStyle = PANEL
    ctx.fillRect(MIDDLE + 84, y - 9, 250, 18)
    ctx.fillStyle = AMBER
    ctx.fillRect(MIDDLE + 84, y - 9, 2.5 * (share ?? 0), 18)
    write(ctx, share === undefined ? '—' : `${Math.round(share)}%`, MIDDLE + 406, y, 24, INK, 'right', 700)
  })

  // 目盛りの文字を大きく見せるため、1.6 倍に広げて描く
  ctx.save()
  ctx.scale(1.6, 1.6)
  drawSpectrogram(ctx, { x: 966 / 1.6, y: 600 / 1.6, w: (RIGHT - 966 + 18) / 1.6, h: 196 / 1.6 }, paintSpectrogram(analysis.spectrogram), analysis.spectrogram)
  ctx.restore()

  stance.forEach((text, i) => write(ctx, text, LEFT, 842 + 30 * i, 20, DIM, 'left'))
}
