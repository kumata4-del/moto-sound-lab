/** 信号処理の部品。どれも状態を持たない（FFT の表だけ使い回す） */

const tables = new Map<number, { cos: Float64Array; sin: Float64Array; hann: Float64Array; re: Float64Array; im: Float64Array }>()

function table(n: number) {
  let t = tables.get(n)
  if (!t) {
    const wave = (f: (i: number) => number, len: number) => Float64Array.from({ length: len }, (_, i) => f(i))
    t = {
      cos: wave(i => Math.cos((2 * Math.PI * i) / n), n / 2),
      sin: wave(i => -Math.sin((2 * Math.PI * i) / n), n / 2),
      hann: wave(i => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n), n),
      re: new Float64Array(n),
      im: new Float64Array(n),
    }
    tables.set(n, t)
  }
  return t
}

/** 2 のべき乗長の複素 FFT（その場で書き換える） */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  const { cos, sin } = table(n)
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const r = re[i]!
      const m = im[i]!
      re[i] = re[j]!
      im[i] = im[j]!
      re[j] = r
      im[j] = m
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1
    const step = n / size
    for (let start = 0; start < n; start += size) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const a = start + k
        const b = a + half
        const br = re[b]! * cos[w]! - im[b]! * sin[w]!
        const bi = re[b]! * sin[w]! + im[b]! * cos[w]!
        re[b] = re[a]! - br
        im[b] = im[a]! - bi
        re[a] = re[a]! + br
        im[a] = im[a]! + bi
      }
    }
  }
}

/** x の from から len 個に Hann 窓をかけ、n 点（零詰め）でパワースペクトルを out[0..n/2] に書く。音の外は 0 とみなす */
export function powerSpectrum(x: Float32Array, from: number, len: number, n: number, out: Float32Array): void {
  const { re, im } = table(n)
  const { hann } = table(len)
  re.fill(0)
  im.fill(0)
  let mean = 0
  for (let i = 0; i < len; i++) mean += x[from + i] ?? 0
  mean /= len
  for (let i = 0; i < len; i++) re[i] = ((x[from + i] ?? mean) - mean) * hann[i]!
  fft(re, im)
  for (let k = 0; k <= n / 2; k++) out[k] = re[k]! ** 2 + im[k]! ** 2
}

const HALF_BAND = [0.3140, -0.0927, 0.0440, -0.0207, 0.0084, -0.0030]

/** 折り返しを抑えて標本数を半分にする（23 タップの半帯域 FIR） */
export function halve(x: Float32Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(x.length >> 1)
  // 端は 0 で延長する。範囲の外を読むと V8 が遅くなるので、先に足しておく
  const pad = new Float32Array(x.length + 24)
  pad.set(x, 12)
  const [a, b, c, d, e, f] = HALF_BAND as [number, number, number, number, number, number]
  for (let i = 0, p = 12; i < out.length; i++, p += 2) {
    out[i] =
      0.5 * pad[p]! +
      a * (pad[p - 1]! + pad[p + 1]!) +
      b * (pad[p - 3]! + pad[p + 3]!) +
      c * (pad[p - 5]! + pad[p + 5]!) +
      d * (pad[p - 7]! + pad[p + 7]!) +
      e * (pad[p - 9]! + pad[p + 9]!) +
      f * (pad[p - 11]! + pad[p + 11]!)
  }
  return out
}

/** 4 次バターワースの高域通過・低域通過。どちらかに 0 を渡すと省く */
export function bandpass(x: Float32Array, rate: number, low: number, high: number): Float32Array<ArrayBuffer> {
  const out = Float32Array.from(x)
  for (const [hz, sign] of [[low, -1], [high, 1]] as const) {
    if (!hz || hz >= rate / 2) continue
    const w = (2 * Math.PI * hz) / rate
    const cos = Math.cos(w)
    for (const q of [0.5412, 1.3066]) {
      const alpha = Math.sin(w) / (2 * q)
      const a0 = 1 + alpha
      const b1 = (sign * (1 - sign * cos)) / a0
      const b0 = (sign * b1) / 2
      const a1 = (-2 * cos) / a0
      const a2 = (1 - alpha) / a0
      let x1 = 0
      let x2 = 0
      let y1 = 0
      let y2 = 0
      for (let i = 0; i < out.length; i++) {
        const v = out[i]!
        const y = b0 * v + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2
        x2 = x1
        x1 = v
        y2 = y1
        y1 = y
        out[i] = y
      }
    }
  }
  return out
}

/** 並べ替えて下から q（0〜1）の位置の値 */
export function quantile(values: ArrayLike<number>, q: number): number {
  const s = Float64Array.from(values).sort()
  if (!s.length) return NaN
  const at = (s.length - 1) * q
  const i = Math.floor(at)
  return s[i]! + ((s[i + 1] ?? s[i]!) - s[i]!) * (at - i)
}

export const median = (values: ArrayLike<number>) => quantile(values, 0.5)

/** from〜to の両端 edge 個のうち、中ほどの値の幅から 8% 外れた所より外を切り落とす。0 は不明として無視する */
export function trim(x: Float32Array, from: number, to: number, edge: number): { from: number; to: number } {
  const usual = x.slice(from, to).filter(v => v > 0)
  const [low, high] = [quantile(usual, 0.1) / 1.08, quantile(usual, 0.9) * 1.08]
  const odd = (v: number) => v > 0 && (v < low || v > high)
  const n = Math.min(edge, (to - from) >> 2)
  const tail = x.subarray(to - n, to).findIndex(odd)
  return { from: from + x.subarray(from, from + n).findLastIndex(odd) + 1, to: tail < 0 ? to : to - n + tail }
}

export function mean(values: ArrayLike<number>): number {
  let s = 0
  for (let i = 0; i < values.length; i++) s += values[i]!
  return s / values.length
}

export function deviation(values: ArrayLike<number>): number {
  const m = mean(values)
  let s = 0
  for (let i = 0; i < values.length; i++) s += (values[i]! - m) ** 2
  return Math.sqrt(s / values.length)
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
export const db = (power: number) => 10 * Math.log10(Math.max(power, 1e-20))
