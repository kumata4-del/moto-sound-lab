import type { Ctx } from './draw.ts'

export const $ = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T

/** 文字は必ず textContent として入る。ファイル名や車名に HTML が混じっていても動かない */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

/** 1 つを選ぶ並び。どれかを押したときだけ pick を呼ぶ */
export function choices<T extends string | number>(box: HTMLElement, name: string, options: { value: T; label: string; notes?: string[] }[], chosen: T, pick: (value: T) => void): void {
  const row = el(
    'div',
    { className: 'choices' },
    ...options.map(({ value, label, notes = [] }) => {
      const input = el('input', { type: 'radio', name, value: String(value), checked: value === chosen, onchange: () => pick(value) })
      return el('label', {}, input, label, ...notes.map(textContent => el('small', { textContent })))
    }),
  )
  // 押したものが作り直されても、キーボードの位置を失わないようにする
  const focused = box.contains(document.activeElement)
  box.querySelector('.choices')?.remove()
  box.append(row)
  if (focused) row.querySelector<HTMLInputElement>(':checked')?.focus({ preventScroll: true })
}

/** 画面の大きさと画素の細かさに合わせた canvas。大きさが変わると draw を呼ぶ。隠れているあいだは描かない */
export class Plate {
  w = 0
  h = 0
  readonly #ctx: Ctx
  constructor(canvas: HTMLCanvasElement, draw: () => void) {
    this.#ctx = canvas.getContext('2d')!
    new ResizeObserver(([{ contentRect }]) => {
      this.w = contentRect.width
      this.h = contentRect.height
      if (this.w) draw()
    }).observe(canvas)
  }

  /** まっさらにして、CSS px で描ける状態で渡す */
  paint(draw: (ctx: Ctx, w: number, h: number) => void): void {
    if (!this.w) return
    const { canvas } = this.#ctx
    const k = devicePixelRatio
    const [w, h] = [Math.round(this.w * k), Math.round(this.h * k)]
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h })
    this.#ctx.setTransform(k, 0, 0, k, 0, 0)
    this.#ctx.clearRect(0, 0, this.w, this.h)
    draw(this.#ctx, this.w, this.h)
  }
}
