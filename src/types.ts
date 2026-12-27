/** モジュール間の約束。解析は「気筒数によらない実測」(Analysis) と「気筒数を決めたあとの読み取り」(Report) の 2 段に分ける。 */

/** 気筒の 5 択。twin は 180°・360°クランク、vtwin は 270°クランクと V ツイン */
export type EngineKind = 'single' | 'twin' | 'vtwin' | 'triple' | 'four'
export interface Engine {
  kind: EngineKind
  stroke: 2 | 4
}
export const ENGINES: { kind: EngineKind; name: string; cylinders: number }[] = [
  { kind: 'single', name: '単気筒', cylinders: 1 },
  { kind: 'twin', name: '2気筒（180°・360°）', cylinders: 2 },
  { kind: 'vtwin', name: '2気筒（270°・Vツイン）', cylinders: 2 },
  { kind: 'triple', name: '3気筒', cylinders: 3 },
  { kind: 'four', name: '4気筒', cylinders: 4 },
]

/** 解析にも再生にも使う音。モノラル、-1〜1 */
export interface Clip {
  name: string
  rate: number
  pcm: Float32Array
}

/** 対数目盛のスペクトログラム。level[列 * rows + 行]、行 0 が FREQ_MIN、最後の行が FREQ_MAX。0〜255 が -75〜0 dB（録音内の最大が 0 dB） */
export interface Spectrogram {
  cols: number
  rows: number
  /** 1 列の長さ（秒） */
  hop: number
  level: Uint8Array
}
export const FREQ_MIN = 20
export const FREQ_MAX = 8000

/** 解析器（Worker）が返す、気筒数の選択によらない実測値 */
export interface Analysis {
  duration: number
  /** 気筒の推定候補。確からしい順で、合計は 1。爆発の周期を見つけられなかった音では空 */
  guesses: { kind: EngineKind; p: number }[]
  spectrogram: Spectrogram
  /** 録音全体の平均スペクトル（dB、最大 0）。FREQ_MIN〜FREQ_MAX を対数等間隔に区切る */
  spectrum: Float32Array
  /** 重低音 20–120、中低音 120–400、中高音 400–2,000、高音 2,000–8,000 Hz のエネルギー比。合計 1 */
  bands: [number, number, number, number]
  /** 音割れの強さ。heavy は判定を保留した録音で、guesses は空、回転数はすべて 0 になる */
  clipping: 'none' | 'some' | 'heavy'
  pulse: Pulse
}

/** 爆発の周期を追った結果。画面は使わず、diagnose にそのまま渡す */
export interface Pulse {
  /** hz・low・high・spike の 1 要素の長さ（秒） */
  hop: number
  /** 追った繰り返しの周波数。0 は見つからなかった所 */
  hz: Float32Array
  /** 気筒の選択ごとの、いちばん合う読み方。at は点火の並び（サイクル）、ratio は繰り返し 1 回が何サイクルか */
  readings: Record<EngineKind, { at: number[]; ratio: number }>
  /** 回転が低く安定した区間（要素の番号） */
  steady: { from: number; to: number }
  /** 大きく回転を上げ下げした所（要素の番号） */
  revs: { from: number; peak: number; to: number }[]
  /** 爆発 1 発ごとの盛り上がり（包絡）と、その帯域別（40–160、160–500、500–1,500、1,500–5,000 Hz） */
  envelope: Float32Array
  layers: Float32Array[]
  envelopeRate: number
  /** 30–800 Hz と 2–8 kHz のエネルギー */
  low: Float32Array
  high: Float32Array
  /** 2–8 kHz の尖度。20 ms の中での尖りを見るので、排気音の強弱には左右されない（雑音で 3、金属の打音で大きい） */
  spike: Float32Array
  bangs: { t: number; over: number }[]
  /** 音割れした標本の割合 */
  clipped: number
  notes: string[]
}

/** 爆発 1 発 */
export interface Strike {
  /** 録音の先頭からの秒 */
  t: number
  /** 何サイクル目か（先頭から 0, 1, 2…）。4 ストなら 1 サイクル = 720°、2 ストなら 360° */
  cycle: number
  /** サイクル内の位置 0〜1 */
  angle: number
  /** 同じ気筒の普段の強さを 1 とした強さ */
  amp: number
  /** 鳴るはずの位置で爆発が抜けた（失火の疑い） */
  miss: boolean
}

export type Grade = 'good' | 'watch' | 'check' | 'none' | 'hold'
export const GRADE_NAME: Record<Grade, string> = { good: '良好', watch: '様子見', check: '要点検', none: '測定なし', hold: '判定保留' }

/** 健康診断の 1 項目 */
export interface Check {
  id: 'idle' | 'rhythm' | 'mech' | 'rev'
  name: string
  grade: Grade
  /** 0〜100。測れなかったときは null */
  score: number | null
  /** 根拠の数値。先頭が主な数値 */
  facts: { label: string; value: string }[]
  comment: string
  /** 抜けを聞き取りきれていない録音なら true。抜けは出ている数より多いかもしれず、そのぶん点数は高めに出る */
  partial?: boolean
}

/** 気筒数とストロークを決めたあとの読み取り。すべて実測から計算する */
export interface Report {
  engine: Engine
  /** 回転計と合わないときの手動の倍率（2 の octave 乗） */
  octave: number
  /** rpm の 1 要素の長さ（秒） */
  hop: number
  /** 回転数の時系列。0 は爆発の周期を追えなかった所 */
  rpm: Float32Array
  /** 爆発周波数の時系列（1 秒あたりの爆発回数）。rpm と同じ並び */
  fire: Float32Array
  /** アイドリング区間。無ければ null */
  idle: { from: number; to: number; rpm: number; sd: number } | null
  /** いちばん高い回転。アイドリングだけの録音では null */
  peak: { t: number; rpm: number } | null
  /** 吹け上がりと回転落ちの速さ（rpm/秒、いちばん大きいふかし）。無ければ null */
  rise: number | null
  fall: number | null
  /** 実測した爆発の間隔（クランク角°）。1 サイクルぶん並べ、合計は 4 ストなら 720、2 ストなら 360。測れなければ空 */
  gaps: number[]
  strikes: Strike[]
  /** アフターファイヤー。over は直前までの排気音の山に対する大きさ（dB） */
  bangs: { t: number; over: number }[]
  /** idle, rhythm, mech, rev の順に 4 項目 */
  checks: Check[]
  /** 音質の評 */
  voice: { name: string; note: string }
  /** 録音状態の注意（音割れ、小さすぎる、など）。無ければ空 */
  notes: string[]
}
