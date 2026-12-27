import '@fontsource/b612/latin-400.css'
import '@fontsource/b612/latin-700.css'
import './style.css'
import { Cancelled, cancel, run } from './analyzer.ts'
import { clipFromFile } from './audio/decode.ts'
import { Player } from './audio/player.ts'
import { clearBase, loadBase, saveBase, type Base } from './audio/store.ts'
import { diagnose } from './dsp/diagnose.ts'
import { DEMOS } from './synth/demos.ts'
import { ENGINES } from './types.ts'
import type { Analysis, Clip, Engine, EngineKind } from './types.ts'
import { mountCockpit, still, type Take } from './ui/cockpit.ts'
import { $, choices, el, Plate } from './ui/dom.ts'
import { drawTachFace, drawTachHand, rpmText } from './ui/draw.ts'
import { drawKarte } from './ui/karte.ts'
import { recordClip } from './ui/recorder.ts'
import { renderChecks, renderDuel, renderTone } from './ui/sheet.ts'
import type { Job } from './worker.ts'

/** 測り終えた音と、その読み方 */
interface Session extends Take {
  title: string
  engine: Engine
  octave: number
}
const VIEWS = ['start', 'record', 'busy', 'result'] as const

const player = new Player()
const cockpit = mountCockpit(player, renderEngine)
let now: Session | null = null
/** 基準（Before）。前回のページで保存したものは、比べる相手ができるまで解析せずに stored に置く */
let base: Session | null = null
let stored: Base | null = null

function show(view: (typeof VIEWS)[number]): void {
  for (const id of VIEWS) $(id).hidden = id !== view
  $('again').hidden = $('title').hidden = view !== 'result'
  if (view !== 'result') player.pause()
  if (view === 'start') renderKept()
  // 「戻る」と「進む」で途切れた解析も、ここで続きから始まる
  if (view === 'result' && !base && stored) void readStored(stored)
  scrollTo(0, 0)
}
/** 測るのをやめたときに戻る画面。前の結果の上で始めていたら、その結果に戻す */
const home = () => show(history.state === 'result' && now ? 'result' : 'start')
function read(clip: Clip, analysis: Analysis, title: string, engine?: Engine, octave = 0): Session {
  const chosen = engine ?? { kind: analysis.guesses[0]?.kind ?? 'single', stroke: 4 }
  return { clip, analysis, title, engine: chosen, octave, report: diagnose(analysis, chosen, octave) }
}

// ── 測る ──

let turn = 0
/** 測る流れを 1 つだけ動かす。新しく始めるか、やめると、前の流れは alive() が false になり、画面に触らずに終わる */
async function flow(steps: (alive: () => boolean) => Promise<void>): Promise<void> {
  stop()
  const mine = turn
  try {
    await steps(() => mine === turn)
  } catch (e) {
    if (mine !== turn) return
    home()
    $('trouble').textContent = (e as Error).message
  }
}
function stop(): void {
  turn++
  cancel()
  $('trouble').textContent = ''
}

function busy(doing: string, tip = ''): void {
  show('busy')
  $('doing').textContent = doing
  $('tip').textContent = tip
  $<HTMLProgressElement>('done').value = 0
}
const progress = (done: number) => ($<HTMLProgressElement>('done').value = done)

async function measure(job: Job, title: string): Promise<void> {
  busy('音を解析しています')
  const { clip, analysis } = await run(job, progress)
  now = read(clip, analysis, title)
  player.load('now', clip)
  player.load('base', base?.clip ?? null)
  // 「戻る」で、ページを離れずにはじめの画面へ戻れるようにする
  if (history.state !== 'result') history.pushState('result', '')
  show('result')
  $('title').textContent = title
  renderAll()
}

const openFile = (file: File) =>
  flow(async alive => {
    busy('ファイルを読み込んでいます')
    const { clip, cut } = await clipFromFile(file, done => {
      if (!alive()) return false
      $('doing').textContent = '再生しながら音を読み取っています'
      $('tip').textContent = 'このファイルは、再生と同じ時間がかかります。始まらないときは画面を 1\u00a0度押してください。'
      progress(done)
      return true
    })
    if (alive()) await measure({ clip }, cut ? `${file.name}（先頭 ${Math.round(clip.pcm.length / clip.rate)} 秒）` : file.name)
  })

$('rec').onclick = () =>
  flow(async alive => {
    const clip = await recordClip(() => {
      // マイクの許可を待つあいだに、ほかの入力が選ばれていることがある
      if (alive()) show('record')
      return alive()
    })
    if (!alive()) return
    if (clip) await measure({ clip }, clip.name)
    else show('start')
  })
$('open').onclick = () => $('file').click()
$<HTMLInputElement>('file').onchange = e => {
  const input = e.currentTarget as HTMLInputElement
  const file = input.files?.[0]
  if (file) void openFile(file)
  // 同じファイルを続けて選んでも、もう一度測れるようにする
  input.value = ''
}
document.ondragover = e => {
  e.preventDefault()
  document.body.classList.toggle('dropping', !!$('record').hidden)
}
document.ondragleave = e => !e.relatedTarget && document.body.classList.remove('dropping')
document.ondrop = e => {
  e.preventDefault()
  document.body.classList.remove('dropping')
  const file = e.dataTransfer?.files[0]
  if (file && $('record').hidden) void openFile(file)
}
$('halt').onclick = () => {
  stop()
  home()
}
$('again').onclick = $('next').onclick = () => history.back()
onpopstate = () => {
  stop()
  home()
}

$('demos').append(
  ...DEMOS.map(({ id, name, note }) => {
    const button = el('button', { type: 'button' }, name, el('span', { textContent: note }))
    button.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>')
    button.onclick = () => {
      // 押した直後でないと音を出せないブラウザがあるので、解析の前に準備しておく
      player.wake()
      void flow(async alive => {
        await measure({ demo: id }, `${name}（合成音）`)
        if (alive()) player.play()
      })
    }
    return el('li', {}, button)
  }),
)

// ── 結果 ──

function renderAll(): void {
  if (!now) return
  const { analysis, report } = now
  cockpit.show(now, rival())
  const doubt = analysis.guesses[0]?.p < 0.6 ? ['音だけでは気筒を決めきれません。実際の気筒数を選んでください。'] : []
  // 判定を保留した理由は、ほかの注意に埋もれさせない（音割れの注意はいつも先頭）
  $('notes').replaceChildren(...[...report.notes, ...doubt].map((textContent, i) => el('li', { textContent, className: !i && analysis.clipping === 'heavy' ? 'warn' : '' })))
  renderEngine()
  renderChecks(report.checks)
  renderTone(analysis, report.voice)
  renderVersus()
  renderKarte()
}

/** いま計器に出ている音。気筒の選び直しは、こちらに効かせる */
const heard = () => (player.slot === 'base' ? base : now)

/** 気筒・ストローク・倍率を選び直す。押した印を先に見せてから計算する */
function reread(engine: Engine, octave: number): void {
  setTimeout(() => {
    const one = heard()
    if (!one) return
    const next = read(one.clip, one.analysis, one.title, engine, octave)
    if (one === now) now = next
    if (one.clip !== base?.clip) return renderAll()
    base = next
    void store(stored!.at)
  })
}

function renderEngine(): void {
  const one = heard()
  if (!one) return
  const { analysis, engine, octave, report } = one
  // 判定を保留した音で気筒が選ばれていると、推定した結果に見える
  document.querySelector<HTMLElement>('.engine')!.hidden = analysis.clipping === 'heavy'
  const kinds = ENGINES.map(({ kind, name }) => {
    const [label, detail = ''] = name.split(/[（）]/)
    const p = analysis.guesses.find(g => g.kind === kind)?.p
    return { value: kind, label, notes: [detail, p === undefined ? '' : `${Math.round(100 * p)}%`].filter(Boolean) }
  })
  choices($('kinds'), 'kind', kinds, engine.kind, (kind: EngineKind) => reread({ ...engine, kind }, octave))
  choices($('strokes'), 'stroke', [{ value: 4 as const, label: '4スト' }, { value: 2 as const, label: '2スト' }], engine.stroke, stroke => reread({ ...engine, stroke }, octave))

  // 回転計と見比べやすい回転で、2 倍ずつ離れた候補を並べる
  const rpm = (report.idle?.rpm ?? report.peak?.rpm ?? Math.max(...report.rpm)) / 2 ** octave
  $('match').hidden = !rpm
  $('octaves').querySelector('legend')!.textContent = report.idle ? 'アイドリング' : '録音中の最高回転'
  const likely = [-2, -1, 0, 1, 2].filter(v => v === octave || (rpm * 2 ** v >= 500 && rpm * 2 ** v <= 16000))
  choices($('octaves'), 'octave', likely.map(value => ({ value, label: `${rpmText(rpm * 2 ** value)} rpm` })), octave, value => reread(engine, value))
}

// ── ビフォー／アフター ──

/** 比べる相手。いま見ている音そのものを基準にしたばかりなら、まだいない */
const rival = () => (base && base.clip !== now?.clip ? base : null)

/** 前回のページで保存した基準を解析して、いまの音と比べる */
async function readStored({ clip, engine, octave, title }: Base): Promise<void> {
  try {
    const { analysis } = await run({ clip })
    base = read(clip, analysis, title, engine, octave)
    player.load('base', clip)
  } catch (e) {
    if (e instanceof Cancelled) return
    stored = null
  }
  renderAll()
}

function renderVersus(): void {
  if (!now) return
  const before = rival()
  const same = base?.clip === now.clip
  // 録り直せない基準を、比べられない音で残させない
  const crushed = now.analysis.clipping === 'heavy'
  $('empty').hidden = !!before
  $('duel').hidden = !before
  $('keep').hidden = same || !!stored || crushed
  $('replace').hidden = crushed
  $('next').hidden = !same
  if (before) {
    $('names').textContent = `Before は「${before.title}」、After は「${now.title}」です。`
    return renderDuel(before, now)
  }
  $('promise').textContent = same
    ? 'この結果を基準（Before）にしました。整備やマフラー交換のあとに、同じ場所で、スマホの位置とふかし方をそろえて録った音を測ると、ここに重ねて比べます。基準はこのブラウザの中だけに残ります。iPhone や Mac の Safari では、このページを 7\u00a0日開かないと消えることがあります。'
    : stored
      ? '保存してある基準を解析しています。'
      : crushed
        ? '音割れがひどいので、この結果は基準（Before）にできません。マフラーから離れて録り直すと、基準に残せます。'
        : 'いまの結果を基準に残しておくと、整備やマフラー交換のあとに録った音と、回転数・音質・4\u00a0項目の診断を重ねて比べられます。'
}

async function keep(): Promise<void> {
  if (!now) return
  base = { ...now }
  player.load('base', null)
  await store(Date.now())
}
async function store(at: number): Promise<void> {
  const { clip, engine, octave, title } = base!
  stored = { clip, engine, octave, title, at }
  renderAll()
  if (!(await saveBase(stored))) $('promise').textContent += 'この端末には保存できなかったので、ページを閉じるまでのあいだ残します。'
}
$('keep').onclick = $('replace').onclick = keep
$('forget').onclick = () => {
  base = stored = null
  player.load('base', null)
  void clearBase()
  renderAll()
}

/** 次に測る音が、何と比べられるかを、はじめの画面でも知らせる */
function renderKept(): void {
  $('kept').hidden = $('kept-label').hidden = !stored
  if (stored) $('kept').textContent = `「${stored.title}」（${new Date(stored.at).toLocaleDateString('ja-JP', { month: 'long', day: 'numeric' })}）と比べます。`
}

// ── カルテ ──

function renderKarte(): void {
  if (!now) return
  const stance = document.querySelector('.stance')!.textContent!.match(/[^。]+。/g)!
  drawKarte($<HTMLCanvasElement>('karte').getContext('2d')!, now, $<HTMLInputElement>('bike').value, new Date(), stance)
}
const picture = () =>
  new Promise<File>((resolve, reject) =>
    $<HTMLCanvasElement>('karte').toBlob(blob => (blob ? resolve(new File([blob], 'motosound-karte.png', { type: 'image/png' })) : reject(new Error('画像を作れませんでした。'))), 'image/png'),
  )
$('bike').oninput = renderKarte
$('save').onclick = async () => {
  const url = URL.createObjectURL(await picture())
  el('a', { href: url, download: 'motosound-karte.png' }).click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
if (navigator.canShare?.({ files: [new File([], 'a.png', { type: 'image/png' })] })) {
  $('share').hidden = false
  // 共有の画面を閉じただけでも例外になる
  $('share').onclick = async () => navigator.share({ files: [await picture()] }).catch(() => {})
}

// ── はじめの画面の回転計 ──

/** 電源を入れたときの、目盛りいっぱいまでの針の往復 */
const SWEEP = 1300
let since = still.matches ? -SWEEP : performance.now()
const rest: Plate = new Plate($('rest'), () => requestAnimationFrame(sweep))
function sweep(clock: number): void {
  const q = Math.min(1, Math.max(0, (clock - since) / SWEEP))
  const rpm = 12000 * Math.sin(Math.PI * q) ** 2
  rest.paint((ctx, w) => {
    drawTachFace(ctx, w / 2, w / 2, w / 2, 12000)
    drawTachHand(ctx, w / 2, w / 2, w / 2, 12000, { rpm: q < 1 ? rpm : 0, peak: null, live: false })
  })
  if (q < 1) requestAnimationFrame(sweep)
}

// canvas は、書体が届く前に描くと代わりの書体のまま残る
void Promise.all(['400', '700'].map(w => document.fonts.load(`${w} 16px B612`))).then(() => {
  since = still.matches ? -SWEEP : performance.now()
  requestAnimationFrame(sweep)
  renderAll()
})
void loadBase().then(kept => {
  stored ??= kept
  renderKept()
})
