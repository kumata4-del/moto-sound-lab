import { BANDS, compare, lineUp, shares, type Row } from '../compare.ts'
import { GRADE_NAME } from '../types.ts'
import type { Analysis, Check, Report } from '../types.ts'
import type { Take } from './cockpit.ts'
import { $, el, Plate } from './dom.ts'
import { AMBER, drawRpm, drawSpectrum, STEEL, tachMax } from './draw.ts'

const at = (percent: number, side: 'left' | 'width' = 'left') => {
  const mark = el('i')
  mark.style[side] = `${percent}%`
  return mark
}

export function renderChecks(checks: Check[]): void {
  $('checks').replaceChildren(
    ...checks.map(({ name, grade, score, facts, comment }) =>
      el(
        'li',
        {},
        el('h3', { textContent: name }),
        el('p', { className: `grade ${grade}`, textContent: GRADE_NAME[grade] }),
        ...(score === null
          ? []
          : [
              el('div', { className: 'gauge' }, el('b', { textContent: String(score) }), el('div', {}, at(score))),
              el('dl', { className: 'facts' }, ...facts.map(f => el('div', {}, el('dt', { textContent: f.label }), el('dd', { textContent: f.value })))),
            ]),
        el('p', { className: 'comment', textContent: comment }),
      ),
    ),
  )
}

let shown: Analysis | null = null
const spectrum: Plate = new Plate($('spectrum'), drawTone)
function drawTone(): void {
  const { spectrum: db } = shown ?? {}
  if (db) spectrum.paint((ctx, w, h) => drawSpectrum(ctx, { x: 0, y: 0, w, h }, { curves: [{ db, color: AMBER }] }))
}

export function renderTone(analysis: Analysis, voice: Report['voice']): void {
  shown = analysis
  drawTone()
  $('voice').replaceChildren(el('b', { textContent: voice.name }), voice.note)
  $('bands').replaceChildren(
    ...BANDS.map(({ name, range }, i) => {
      const share = shares(analysis)?.[i]
      return el('li', {}, el('span', { textContent: name }), el('div', { className: 'bar' }, at(share ?? 0, 'width')), el('b', { textContent: share === undefined ? '—' : `${Math.round(share)}%` }), el('small', { textContent: range }))
    }),
  )
}

/** 比べる 2 つ。null は、まだ比べる相手がいない */
let pair: { before: Take; after: Take } | null = null

const drawings: [string, (plate: Plate, p: { before: Take; after: Take }) => void][] = [
  [
    'duel-rpm',
    (plate, { before, after }) => {
      const lines = lineUp(before, after)
      const max = tachMax(Math.max(before.report.peak?.rpm ?? 0, after.report.peak?.rpm ?? 0))
      const curves = [{ rpm: lines.before, hop: lines.hop, color: STEEL }, { rpm: lines.after, hop: lines.hop, color: AMBER }]
      plate.paint((ctx, w, h) => drawRpm(ctx, { x: 0, y: 0, w, h }, { curves, duration: lines.duration, max, idle: null, peak: null, bangs: [], misses: [] }))
    },
  ],
  [
    'duel-spectrum',
    (plate, { before, after }) => {
      const curves = [{ db: before.analysis.spectrum, color: STEEL }, { db: after.analysis.spectrum, color: AMBER }]
      plate.paint((ctx, w, h) => drawSpectrum(ctx, { x: 0, y: 0, w, h }, { curves }))
    },
  ],
]
const plates = drawings.map(([id, draw]) => {
  const redraw = () => pair && draw(plate, pair)
  const plate: Plate = new Plate($(id), redraw)
  return redraw
})

function table(title: string, rows: Row[]): HTMLTableElement {
  const word = { 1: '改善', 0: '', [-1]: '悪化' }
  const head = [title, 'Before', 'After', '差'].map(textContent => el('th', { textContent, scope: 'col' }))
  const body = rows.map(({ label, unit, before, after, change, trend }) =>
    el(
      'tr',
      {},
      el('th', { scope: 'row' }, label, ...(unit ? [' ', el('small', { textContent: unit })] : [])),
      ...[before, after].map(textContent => el('td', { textContent })),
      el('td', {}, change, ...(trend ? [' ', el('small', { textContent: word[trend] })] : [])),
    ),
  )
  return el('table', {}, el('thead', {}, el('tr', {}, ...head)), el('tbody', {}, ...body))
}

export function renderDuel(before: Take, after: Take): void {
  pair = { before, after }
  const { warning, summary, speed, checks, bands } = compare(before, after)
  $('summary').replaceChildren(...(warning ? [el('li', { className: 'warn', textContent: warning })] : []), ...summary.map(textContent => el('li', { textContent })))
  $('tables').replaceChildren(table('回転', speed), table('健康診断', checks), table('音質', bands))
  for (const redraw of plates) redraw()
}
