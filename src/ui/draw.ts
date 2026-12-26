/** canvas に描く計器。どれも渡された箱（CSS px）から形を決める純関数で、画面とカルテ PNG が同じものを使う */
export { AMBER, CARBON, DIM, GREEN, INK, LINE, PANEL, RED, STEEL, font, rpmText } from './draw-base.ts'
export type { Box, Ctx } from './draw-base.ts'
export { drawCrank, drawTachFace, drawTachHand, tachMax } from './draw-dials.ts'
export { drawLiveSpectrum, drawPlayhead, drawRpm, drawScope, drawSpectrogram, drawSpectrum, paintSpectrogram, timeAt, timeX } from './draw-charts.ts'
