import type { EngineSpec } from './engine.ts'

export type DemoId = 'single' | 'vtwin' | 'four' | 'uneven' | 'noisy'

// \u00a0 と \u2060 は、「8〜11 発」のような数字のまとまりを行の終わりで分けないため
export const DEMOS: { id: DemoId; name: string; note: string; spec: EngineSpec }[] = [
  {
    id: 'single',
    name: '単気筒',
    note: '1,250 rpm のアイドリングから 4,800 rpm までふかした、健康な単気筒。',
    spec: { angles: [0], idle: 1250, peak: 4800, seed: 11 },
  },
  {
    id: 'vtwin',
    name: '2気筒・270°クランク',
    note: '270° と 450° の間隔で交互に爆発する、健康な 2\u00a0気筒。',
    spec: { angles: [0, 270], idle: 1350, peak: 6500, seed: 22 },
  },
  {
    id: 'four',
    name: '直列4気筒',
    note: '180° ごとに爆発し、10,500 rpm まで回る健康な 4\u00a0気筒。',
    spec: {
      angles: [0, 180, 360, 540], idle: 1300, peak: 10500, seed: 33, inertia: 0.36, spread: 0.02,
      exhaust: { tail: 0.6, muffler: 0.5, area: 2.5 },
    },
  },
  {
    id: 'uneven',
    name: 'アイドリング不整脈と軽度失火',
    note: '回転が約 ±12% で波打ち、8〜\u206011\u00a0発に 1\u00a0回失火する単気筒。',
    spec: {
      angles: [0], idle: 1250, peak: 4800, seed: 44, seconds: 13,
      revs: [{ at: 8, rpm: 4200, hold: 0.1 }], hunting: { depth: 0.115, hz: 0.65 }, misfire: [8, 11],
    },
  },
  {
    id: 'noisy',
    name: '高周波メカノイズとアフターファイヤー',
    note: '2〜\u20608 kHz の打音が続き、回転が落ちる間に破裂音が 3\u00a0回出る 4\u00a0気筒。',
    spec: { angles: [0, 180, 360, 540], idle: 1200, peak: 8500, seed: 55, clatter: 30, afterfire: [0.33, 0.55, 0.88] },
  },
]
