/** 4 ストロークの排気音を物理モデルで 1 標本ずつ作る。答え（Truth）は音と分けて返し、解析器には音だけを渡す */

interface Exhaust {
  /** 枝管、集合部から消音器まで、消音器の長さ（m） */
  header: number
  tail: number
  muffler: number
  /** 消音器の断面積（尾管の何倍か）。大きいと膨張室、1 に近いと直管 */
  area: number
  /** 吸音材が効き始める高さ（Hz） */
  soak: number
  /** 出口の半径（m） */
  mouth: number
}

export interface EngineSpec {
  /** 爆発の位置。720° のサイクル内の角度を 1 気筒に 1 つ */
  angles: number[]
  /** アイドリングと、全開で回す上限の回転数。revs を省くと、軽く 1 回あおってから上限まで吹かす */
  idle: number
  peak: number
  seed?: number
  /** 録音の長さ（秒） */
  seconds?: number
  /** 吹かし。at 秒で開け、rpm に届いて hold 秒たったら閉じる。[] ならアイドリングだけ */
  revs?: { at: number; rpm: number; hold: number }[]
  /** 摩擦がなければ全開で 0 から peak まで上がる秒数。はずみ車が重いほど長い */
  inertia?: number
  /** アイドリングの波打ち。depth 0.12 は ±12% */
  hunting?: { depth: number; hz: number }
  /** アイドリング中の失火の間隔（何発に 1 発か。最小と最大） */
  misfire?: [number, number]
  /** 動弁系の打音。健康なら 1 */
  clatter?: number
  /** アフターファイヤー。最後の吹かしでアクセルを閉じてからの秒数 */
  afterfire?: number[]
  /** 気筒どうしの差（標準偏差）。爆発の強さと枝管の長さに効く */
  spread?: number
  exhaust?: Partial<Exhaust>
}

export interface Truth {
  /** rpm の 1 要素の長さ（秒） */
  hop: number
  rpm: Float32Array
  /** t は爆発の音の先頭が録音に現れる秒 */
  fires: { t: number; cyl: number; miss: boolean }[]
  bangs: number[]
}

const STEP = 0.001 // 回転数を解く刻み（秒）
const LEAD = 0.5 // 録音の前から回しておき、先頭から定常の音にする（秒）
const GAS = 520 // 熱い排気の中の音速（m/s）
// 排気弁が開いてからのクランク角
const EXHAUST_CLOSES = 250
const INTAKE_OPENS = 215
const INTAKE_CLOSES = 460
const DRAIN = 36 // 筒の中の残りの圧力が 1/e に減るまで
/** 気筒数ごとの既定。枝管・尾管・消音器の長さ（m）と、慣性（秒） */
const LAYOUTS = [[0.7, 0.6, 0.5, 0.7], [0.55, 0.6, 0.4, 0.5], [0.5, 0.6, 0.4, 0.45], [0.48, 0.3, 0.3, 0.42]]
/** 弁が座る衝撃で鳴る金属の固有振動（Hz、共振の鋭さ、大きさ） */
const MODES = [[2350, 18, 1], [3180, 24, 0.7], [4120, 28, 0.4], [5480, 30, 0.25], [7150, 30, 0.15]]

/** 種が同じなら同じ並びになる乱数（mulberry32） */
function dice(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296
  }
}
/** 平均 0、標準偏差 1。±4.2 で止まるので外れ値が出ない */
const gauss = (random: () => number) => (random() + random() + random() + random() + random() + random() - 3) * Math.SQRT2
/** 0〜1 の間だけ盛り上がる山 */
const hump = (x: number) => (x > 0 && x < 1 ? 16 * x * x * (1 - x) * (1 - x) : 0)
const onePole = (hz: number, rate: number) => 1 - Math.exp(-2 * Math.PI * hz / rate)

/** 両向きの圧力波が通る管。1 回通るごとに gain 倍になり、cut Hz より上はさらに減る */
class Tube {
  right = 0
  left = 0
  i = 0
  toRight: Float64Array
  toLeft: Float64Array
  keep: number
  gain: number
  constructor(metres: number, cut: number, gain: number, rate: number) {
    this.toRight = new Float64Array(Math.max(1, Math.round(metres / GAS * rate)))
    this.toLeft = new Float64Array(this.toRight.length)
    this.keep = onePole(cut, rate)
    this.gain = gain
  }
  read() {
    this.right += (this.toRight[this.i] * this.gain - this.right) * this.keep
    this.left += (this.toLeft[this.i] * this.gain - this.left) * this.keep
  }
  write(right: number, left: number) {
    this.toRight[this.i] = right
    this.toLeft[this.i] = left
    if (++this.i === this.toRight.length) this.i = 0
  }
}

/** アクセル操作と慣性から、回転数とスロットル開度を STEP 刻みで解く。先頭は録音の LEAD 秒前 */
function drive(spec: EngineSpec, seconds: number, inertia: number, random: () => number) {
  const { idle, peak, hunting = { depth: 0, hz: 0 } } = spec
  const revs = spec.revs ?? [{ at: 5.3, rpm: idle + (peak - idle) * 0.3, hold: 0.05 }, { at: 7.3, rpm: peak, hold: 0.3 }]
  const rpm = new Float32Array(Math.ceil((LEAD + seconds) / STEP) + 2)
  const throttle = new Float32Array(rpm.length)
  // x は peak を 1 とした回転数。drag は回し続けるのに要る開度で、閉じると減速の強さになる
  const drag = (x: number) => 0.1 + 0.45 * x
  let x = idle / peak
  let open = drag(x)
  let wander = 0
  let { depth, hz } = hunting
  let phase = random()
  let k = 0
  let close = Infinity
  let closed = 0
  for (let i = 0; i < rpm.length; i++) {
    const t = i * STEP - LEAD
    wander += -wander * STEP / 0.6 + 0.004 * Math.sqrt(2 * STEP / 0.6) * gauss(random)
    phase += hz * STEP
    if (phase >= 1) {
      phase -= 1
      hz = hunting.hz * (0.85 + 0.3 * random())
      depth = hunting.depth * (0.92 + 0.16 * random())
    }
    let want = idle * (1 + depth * Math.sin(2 * Math.PI * phase))
    if (k < revs.length && t >= revs[k].at) {
      want = revs[k].rpm
      if (close === Infinity && x * peak > want * 0.98) close = t + revs[k].hold
      if (t >= close) {
        k++
        close = Infinity
        closed = t
      }
    }
    const ask = Math.min(1, Math.max(0, drag(x) + 12 * (want * (1 + wander) / peak - x)))
    open += (ask - open) * STEP / 0.025
    x += (open - drag(x)) * STEP / inertia
    rpm[i] = x * peak
    throttle[i] = open
  }
  return { rpm, throttle, closed }
}

export function synthesize(spec: EngineSpec, rate = 44100): { pcm: Float32Array; rate: number; truth: Truth } {
  const { angles, idle, peak, seed = 1, seconds = 12.5, misfire, clatter = 1, afterfire = [], spread = 0.03 } = spec
  const random = dice(seed)
  const hiss = dice(~seed)
  const [header, tailLength, mufflerLength, inertia] = LAYOUTS[Math.min(angles.length, 4) - 1]
  const { rpm, throttle, closed } = drive(spec, seconds, spec.inertia ?? inertia, random)
  const fires: Truth['fires'] = []
  const bangs = afterfire.map((s) => closed + s)
  const bangAt = bangs.map((s) => Math.round(s * rate))

  const shape: Exhaust = { header, tail: tailLength, muffler: mufflerLength, area: 3, soak: 500, mouth: 0.03, ...spec.exhaust }
  // 触媒と曲がりで、尾管を通るうちに衝撃の角が丸くなる
  const tail = new Tube(shape.tail, 1500, 0.985, rate)
  const muffler = new Tube(shape.muffler, shape.soak, 0.96, rate)
  const outlet = new Tube(0.12, 13000, 0.99, rate)
  // 断面積は枝管 1 本を 1 とする
  const tailArea = 1 + 0.35 * (angles.length - 1)
  const mufflerArea = tailArea * shape.area
  // 集合部で太くなると流れは遅くなる。乱流の強さは、枝管 1 本のときの流速にそろえて決める
  const crowd = (angles.length + tailArea) / 2
  const cylinders = angles.map((angle) => {
    const header = new Tube(shape.header * (1 + spread * gauss(random)), 7400, 0.985, rate)
    return {
      header,
      travel: [header, tail, muffler, outlet].reduce((sum, t) => sum + t.toRight.length, 0) / rate,
      gain: 1 + spread * gauss(random),
      // 弁が座る強さ。排気弁と吸気弁
      taps: [0, 0].map(() => 0.00012 * clatter * Math.exp(0.4 * gauss(random))),
      cycle: angle - 720,
      start: angle - 720,
      next: angle,
      burn: 0,
      push: 0,
      front: 10,
      seat: Infinity,
      valve: 0,
    }
  })
  const modes = MODES.map(([hz, q, gain]) => {
    const r = Math.exp(-Math.PI * hz / q / rate)
    const w = 2 * Math.PI * hz / rate
    return { gain: gain * Math.sin(w), a: 2 * r * Math.cos(w), b: -r * r, y1: 0, y2: 0 }
  })

  const total = Math.round(seconds * rate)
  const lead = Math.round(LEAD * rate)
  const pcm = new Float32Array(total)
  const road = new Float64Array(Math.round(0.0022 * rate))
  const kTurbulence = onePole(1200, rate)
  // 波長が出口の周より短い音は、管へ戻らずに外へ抜ける
  const kMouth = onePole(GAS / (2 * Math.PI * shape.mouth), rate)
  const kIntakeTop = onePole(1200, rate)
  const kIntakeBottom = onePole(250, rate)
  const kRoad = onePole(5000, rate)
  const kPhone = onePole(40, rate)
  let crank = random() * 720
  let untilMiss = misfire ? misfire[0] : 0
  let swirl = 0
  let turbulence = 0
  let mouth = 0
  let steady = 0
  let intakeTop = 0
  let intakeBottom = 0
  let bounce = 0
  let low = 0
  // 直前の 1 サイクルと、いまのサイクルでいちばん大きい音
  let loud = 0
  let crest = 0
  let bangSize = 0
  let bangAge = Infinity
  let top = 0

  for (let n = -lead; n < total; n++) {
    const at = (n + lead) / rate / STEP
    const i = Math.floor(at)
    const speed = rpm[i] + (rpm[i + 1] - rpm[i]) * (at - i)
    const gas = throttle[i]
    const turn = speed * 6 / rate
    crank += turn
    const drain = Math.exp(-turn / DRAIN)
    const noise = hiss() * 2 - 1
    swirl += (noise - swirl) * kTurbulence
    turbulence += (swirl - turbulence) * kTurbulence

    tail.read()
    muffler.read()
    outlet.read()
    let joint = tail.left * tailArea
    let suction = 0
    for (let k = 0; k < cylinders.length; k++) {
      const c = cylinders[k]
      c.burn *= drain
      if (crank >= c.next) {
        const since = crank - c.next
        // 燃え方のばらつき。回転が上がるほど小さい
        const rough = Math.max(0.3, idle / speed)
        const miss = misfire !== undefined && speed < idle * 1.2 && --untilMiss <= 0
        if (miss) untilMiss = misfire[0] + Math.floor(random() * (misfire[1] - misfire[0] + 1))
        const power = (0.35 + 0.65 * gas) * (speed / peak) ** 0.25 * c.gain
        c.burn = power * (miss ? 0.04 : 1 + 0.04 * rough * gauss(random)) * Math.exp(-since / DRAIN)
        c.push = 0.18 * power
        // 負荷が高いほど、圧力の波は管の途中で切り立つ
        c.front = 12 - 6 * gas + speed * 0.002
        const t = (n - since / turn) / rate + c.travel
        if (t >= 0 && t < seconds) fires.push({ t, cyl: k, miss })
        c.start = c.next
        c.cycle += 720
        c.next = c.cycle + 720 + 0.007 * 720 / angles.length * rough * gauss(random)
        c.seat = EXHAUST_CLOSES
        if (k === 0) {
          loud = crest
          crest = 0
        }
      }
      if (crank - c.cycle >= c.seat) {
        const intake = c.seat === INTAKE_CLOSES
        const tap = c.taps[intake ? 1 : 0] * (1 + 0.2 * gauss(random))
        for (const m of modes) m.y1 += tap * m.gain * (0.4 + 1.2 * random())
        c.seat = intake ? Infinity : INTAKE_CLOSES
      }
      const x = crank - c.start
      const lift = hump(x / EXHAUST_CLOSES)
      suction += hump((x - INTAKE_OPENS) / (INTAKE_CLOSES - INTAKE_OPENS))
      const flow = c.burn * (x < c.front ? Math.sin(Math.PI / 2 * x / c.front) : 1) + c.push * lift
      c.header.read()
      joint += c.header.right
      // 閉じた弁は波をそのまま返し、開いた弁は流れが速いほど吸う。乱流の音は流速の 2 乗で増える
      c.valve = (0.97 - (0.1 + 0.4 * speed / peak) * lift) * c.header.left + flow * (1 + 2.4 * turbulence * flow)
    }
    // 集合部ではどの管も圧力が等しく、流れの合計は 0
    joint *= 2 / (cylinders.length + tailArea)
    for (let k = 0; k < cylinders.length; k++) cylinders[k].header.write(cylinders[k].valve, joint - cylinders[k].header.right)

    let bang = 0
    if (bangAt.includes(n)) {
      bangAge = 0
      bangSize = loud * (6 + random())
    }
    if (bangAge < 0.08) {
      const age = bangAge / 0.0018
      bang = bangSize * (Math.min(1, bangAge * rate / 3) * (1 - age) * Math.exp(-age) + (0.1 * noise + 0.6 * swirl) * Math.exp(-bangAge / 0.016))
      bangAge += 1 / rate
    }

    const inlet = 2 * (tail.right * tailArea + muffler.left * mufflerArea) / (tailArea + mufflerArea)
    const exit = 2 * (muffler.right * mufflerArea + outlet.left * tailArea) / (mufflerArea + tailArea)
    mouth += (outlet.right - mouth) * kMouth
    tail.write(joint - tail.left, inlet - tail.right)
    muffler.write(inlet - muffler.left, exit - muffler.right + 0.5 * bang)
    outlet.write(exit - outlet.left + bang, -0.96 * mouth)

    // 外へ届くのは、出口の流れのうち速く変わる分だけ
    let stream = outlet.right + 0.96 * mouth
    stream *= 1 + 0.2 * turbulence * crowd * Math.abs(stream)
    steady += (stream - steady) * kMouth
    let sound = stream - steady

    // 吸気は、吸い込む脈そのもの（0.5）と流れの乱れの両方が鳴る
    intakeTop += ((0.5 + noise) * suction * gas * speed / peak - intakeTop) * kIntakeTop
    intakeBottom += (intakeTop - intakeBottom) * kIntakeBottom
    sound += 0.015 * (intakeTop - intakeBottom)
    for (let k = 0; k < modes.length; k++) {
      const m = modes[k]
      const y = m.a * m.y1 + m.b * m.y2
      m.y2 = m.y1
      m.y1 = y
      sound += y
    }

    // 路面で跳ね返った音が 2.2 ms 遅れて重なる（胸の高さのスマホと、地上 0.5 m の出口）
    const j = (n + lead) % road.length
    bounce += (road[j] - bounce) * kRoad
    road[j] = sound
    sound += 0.4 * bounce
    low += (sound - low) * kPhone
    sound -= low
    crest = Math.max(crest, Math.abs(sound))
    if (n >= 0) {
      pcm[n] = sound
      top = Math.max(top, Math.abs(sound))
    }
  }

  // いちばん大きい所を 0.85 に合わせ、周りの音（約 -58 dBFS）を足し、両端を 20 ms で絞る
  let rumble = 0
  for (let n = 0; n < total; n++) {
    const noise = hiss() * 2 - 1
    rumble += (noise - rumble) * 0.05
    pcm[n] = (pcm[n] * 0.85 / top + 0.012 * rumble + 0.001 * noise) * Math.min(1, n / rate / 0.02, (total - 1 - n) / rate / 0.02)
  }
  const hop = 0.01
  const smooth = Float32Array.from({ length: Math.round(seconds / hop) + 1 }, (_, i) => rpm[Math.round((LEAD + i * hop) / STEP)])
  return { pcm, rate, truth: { hop, rpm: smooth, fires: fires.sort((a, b) => a.t - b.t), bangs } }
}
