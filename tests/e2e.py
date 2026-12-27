"""docs/ を実 Chrome で開き、3 つの画角で全機能を通す。python tests/e2e.py [画像を置くフォルダ [画角…]]

共有ロックは画角ごとに取り直し、ほかの案件が間に入れるようにする。画像を置くフォルダを渡すと、目で見るための画面と PNG を残す。
"""
import base64
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time

from chrome import LOCK, VIEWS, chrome, open_page, site

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None

# 名前、気筒、アイドリング、最高回転、良好でない項目
DEMOS = [
    ("単気筒", "single", 1250, 4800, []),
    ("2気筒・270°クランク", "vtwin", 1350, 6500, []),
    ("直列4気筒", "four", 1300, 10500, []),
    ("アイドリング不整脈と軽度失火", "single", 1250, 4200, ["アイドリング安定度", "爆発リズム均一性"]),
    ("高周波メカノイズとアフターファイヤー", "four", 1200, 8500, ["高周波メカノイズ", "吹け上がりとアフターファイヤー"]),
]
CYLINDERS = {"single": 1, "twin": 2, "vtwin": 2, "triple": 3, "four": 4}

# 横にはみ出した所、箱や画面からこぼれた文字、重なった文字を挙げる
AUDIT = """() => {
  const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth
  const out = wide > 0 ? [`横に ${wide}px はみ出し`] : []
  const seen = []
  for (const e of document.querySelectorAll('body *')) {
    if (!e.checkVisibility()) continue
    const style = getComputedStyle(e)
    // 読み上げのためだけの文字
    if (style.position === 'absolute' && style.clipPath === 'inset(50%)') continue
    const box = e.getBoundingClientRect()
    for (const node of e.childNodes) {
      if (node.nodeType !== 3 || !node.data.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const text = range.getBoundingClientRect()
      const lines = [...range.getClientRects()]
      const size = parseFloat(style.fontSize)
      const name = `「${node.data.trim().slice(0, 24)}」`
      if (text.width < 2.2 * size && lines.length > 2) out.push(`${name} が縦につぶれている`)
      if (text.left < -0.5 || text.right > innerWidth + 0.5) out.push(`${name} が画面の外`)
      if (style.display !== 'inline' && (text.right > box.right + 1 || text.left < box.left - 1)) out.push(`${name} が箱からこぼれている`)
      if (style.overflowY !== 'visible' && (text.bottom > box.bottom + 1 || text.top < box.top - 1)) out.push(`${name} の上下が切れている`)
      for (const line of lines) {
        for (const o of seen) {
          const high = Math.min(o.line.bottom, line.bottom) - Math.max(o.line.top, line.top)
          const overlap = Math.min(o.line.right, line.right) - Math.max(o.line.left, line.left)
          if (o.name !== name && overlap > 2 && high > 0.35 * Math.min(o.line.height, line.height)) out.push(`${o.name} と ${name} が重なっている`)
        }
        seen.push({ name, line })
      }
    }
  }
  return out
}"""

SYNTH = """
import { writeFileSync } from 'node:fs'
import { synthesize } from './src/synth/engine.ts'
const [path, spec] = process.argv.slice(1)
const { gain = 1, ...engine } = JSON.parse(spec)
const { pcm: clean, rate } = synthesize(engine)
// 16 ビットの WAV にするときに ±1 を超えた分が切れて、音割れになる
const pcm = clean.map(v => gain * v)
const b = Buffer.alloc(44 + 2 * pcm.length)
b.write('RIFF'); b.writeUInt32LE(36 + 2 * pcm.length, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16)
b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(2 * rate, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
b.write('data', 36); b.writeUInt32LE(2 * pcm.length, 40)
pcm.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + 2 * i))
writeFileSync(path, b)
"""


def wav(path: pathlib.Path, **spec) -> pathlib.Path:
    subprocess.run(["node", "--input-type=module", "-e", SYNTH, str(path), json.dumps(spec)], cwd=ROOT, check=True)
    return path


def ffmpeg(source: pathlib.Path, target: pathlib.Path, *how: str) -> pathlib.Path:
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(source), *how, str(target)], check=True)
    return target


def lock_everywhere(folder: pathlib.Path):
    """どの worktree から動かしても、同じ共有ロックを指すか"""
    away = folder / "workspaces" / "moto" / "tests"
    away.mkdir(parents=True)
    (away / "chrome.py").write_bytes((ROOT / "tests" / "chrome.py").read_bytes())
    env = {k: v for k, v in os.environ.items() if k != "CHROME_LOCK"}
    lock = lambda **more: subprocess.run([sys.executable, "-B", "-c", "import chrome; print(chrome.LOCK)"], cwd=away, env=env | more, check=True, capture_output=True, text=True).stdout.strip()
    check(lock() == r"C:\Users\kumat\orca\projects\.chrome_webgl.lock", f"別の場所から動かしても共有ロックを指す {lock()}")
    check(lock(CHROME_LOCK=r"D:\other.lock") == r"D:\other.lock", "CHROME_LOCK で変えられる")
    print("  この回のロック", LOCK)


failures: list[str] = []


def check(ok: bool, what: str):
    if not ok:
        failures.append(what)
    print("  ○" if ok else "  ×", what)


def near(value: float, wanted: float, share: float, what: str):
    check(abs(value / wanted - 1) < share, f"{what}: {value:,.0f}（目安 {wanted:,.0f}）")


class Bench:
    def __init__(self, page, view, trouble):
        self.page, self.view, self.trouble = page, view, trouble

    def shot(self, name: str, full: bool = False):
        if SHOTS:
            self.page.screenshot(path=SHOTS / f"{self.view}-{name}.png", full_page=full)

    def tidy(self, where: str):
        check(not (found := self.page.evaluate(AUDIT)), f"{where}: はみ出しと文字切れなし {found or ''}")
        # 計器の canvas が互いを押し広げて伸び続けていないか
        high = [self.page.evaluate("document.querySelector('.cockpit').offsetHeight") for _ in range(2) if not self.page.wait_for_timeout(200)]
        check(high[0] == high[1] < 1200, f"{where}: 計器の高さが動かない {high}")

    def until(self, js: str, seconds: float = 30):
        """js が真になるまで待つ。ページ内の eval を CSP が止めるので、Playwright の wait_for_function は使えない"""
        end = time.monotonic() + seconds
        while not self.page.evaluate(js):
            if time.monotonic() > end:
                raise TimeoutError(js)
            self.page.wait_for_timeout(50)

    def wait_result(self):
        self.page.wait_for_selector("#result:not([hidden])", timeout=90_000)

    def open(self, file: pathlib.Path):
        self.page.locator("#file").set_input_files(str(file))
        self.until(f"document.getElementById('title').textContent === '{file.name}' && !document.getElementById('result').hidden", 90)

    def demo(self, name: str):
        self.page.locator("#demos button", has_text=re.compile("^" + re.escape(name))).click()
        self.wait_result()

    def pause(self):
        if self.page.locator("#play").get_attribute("aria-label") == "一時停止":
            self.page.locator("#play").click()

    def seek(self, share: float):
        """グラフの中の横位置を押す"""
        box = self.page.locator("#chart").bounding_box()
        self.page.mouse.click(box["x"] + box["width"] * share, box["y"] + 40)
        self.page.wait_for_timeout(250)

    def rpm(self) -> float:
        """回転計と同じ、再生位置の回転数"""
        found = re.search(r"([\d,]+) rpm", self.page.locator("#chart").get_attribute("aria-valuetext"))
        return float(found[1].replace(",", "")) if found else 0

    def kind(self) -> str:
        return self.page.locator("#kinds :checked").get_attribute("value")

    def highest(self) -> float:
        """グラフの山のあたりを細かくたどって、いちばん高い回転を探す"""
        return max(self.page.evaluate("""async () => {
          const chart = document.getElementById('chart'), box = chart.getBoundingClientRect(), out = []
          for (let k = 0.6; k < 0.78; k += 0.008) {
            chart.dispatchEvent(new PointerEvent('pointerdown', { clientX: box.left + box.width * k, clientY: box.top + 40, pointerId: 1, bubbles: true }))
            await new Promise(requestAnimationFrame)
            out.push(Number((chart.ariaValueText.match(/([\\d,]+) rpm/) ?? ['', '0'])[1].replaceAll(',', '')))
          }
          return out
        }"""))


def all_demos(b: Bench):
    page = b.page
    # 起動したばかりの画面なし Chrome は、撮影を頼むまで描画のコマを作らないことがある
    page.screenshot()
    b.until("document.getElementById('rest').width !== 300")
    # 目盛りいっぱいまで往復した針が 0 に戻るまで
    page.wait_for_timeout(1500)
    b.tidy("はじめの画面")
    b.shot("start", full=True)
    for i, (name, kind, idle, peak, bad) in enumerate(DEMOS):
        print(f" {b.view} デモ {name}")
        b.demo(name)
        # デモは押したら鳴り始める。再生位置と回転計がいっしょに動くか
        page.wait_for_timeout(700)
        first = float(page.locator("#chart").get_attribute("aria-valuenow"))
        page.wait_for_timeout(500)
        second = float(page.locator("#chart").get_attribute("aria-valuenow"))
        check(0.2 < second - first < 1.2, f"再生が進む {first} → {second} 秒")
        b.pause()
        check(b.kind() == kind, f"気筒の推定 {b.kind()}")
        b.seek(0.3)
        near(b.rpm(), idle, 0.16 if bad and i == 3 else 0.03, "アイドリング")
        near(b.highest(), peak, 0.03, "最高回転")
        rows = page.locator("#checks li").all_inner_texts()
        check(len(rows) == 4, "診断は 4 項目")
        got = [r.split("\n")[0] for r in rows if "良好" not in r]
        check(got == bad, f"良好でない項目 {got}")
        b.seek(0.6)
        if not i:
            turn(b)
        b.tidy("結果の画面")
        b.shot(f"demo{i + 1}", full=True)
        page.locator("#again").click()
        page.wait_for_selector("#start:not([hidden])")


def turn(b: Bench):
    """画面を回したり細くしたりして戻しても、計器が元の大きさに戻るか"""
    high = "document.querySelector('.cockpit').offsetHeight"
    before = b.page.evaluate(high)
    width, height = VIEWS[b.view]
    for size in [(height, width), (320, 640), (width, height)]:
        b.page.set_viewport_size({"width": size[0], "height": size[1]})
        b.page.wait_for_timeout(300)
    check(b.page.evaluate(high) == before, f"画面を回して戻すと、計器の高さも戻る {before} → {b.page.evaluate(high)}")


def switch(b: Bench):
    print(f" {b.view} 気筒とストロークの切り替え")
    page = b.page
    b.demo("直列4気筒")
    b.pause()
    b.seek(0.3)
    base = b.rpm()
    for kind, stroke, factor in [("twin", 4, 2), ("single", 4, 4), ("triple", 4, 4 / 3), ("four", 2, 0.5), ("four", 4, 1)]:
        page.locator(f"#kinds label:has([value={kind}])").click()
        page.locator(f'#strokes label:has([value="{stroke}"])').click()
        b.until(f"document.getElementById('formula').textContent.includes('× {120 if stroke == 4 else 60} ÷ {CYLINDERS[kind]} 気筒')")
        page.wait_for_timeout(100)
        near(b.rpm(), base * factor, 0.02, f"{kind} {stroke} スト")
    ms = page.evaluate("""() => new Promise(done => {
      const formula = document.getElementById('formula'), from = performance.now()
      new MutationObserver(() => done(performance.now() - from)).observe(formula, { childList: true, characterData: true, subtree: true })
      document.querySelector('#kinds [value=twin]').click()
    })""")
    check(ms < 1500, f"押してから回転数が変わるまで {ms:.0f} ms")
    page.locator("#kinds label:has([value=four])").click()
    page.locator("#match summary").click()
    b.tidy("回転計と合わないとき")
    page.locator('#octaves label:has([value="-1"])').click()
    page.wait_for_timeout(400)
    near(b.rpm(), base / 2, 0.02, "回転計に合わせて半分")


def versus(b: Bench, url: str):
    print(f" {b.view} ビフォー／アフター")
    page = b.page
    page.goto(url)
    b.demo("アイドリング不整脈と軽度失火")
    b.pause()
    page.locator("#keep").click()
    page.wait_for_selector("#next:not([hidden])")
    b.tidy("基準を保存した直後")
    # ページを開き直しても残っているか
    page.reload()
    page.wait_for_selector("#kept:not([hidden])")
    check("アイドリング不整脈" in page.locator("#kept").inner_text(), "開き直しても基準が残る")
    b.demo("単気筒")
    # 基準を解析している途中で戻って進んでも、比較が出る
    page.go_back()
    page.wait_for_selector("#start:not([hidden])")
    page.go_forward()
    page.wait_for_selector("#duel:not([hidden])", timeout=90_000)
    b.pause()
    summary = page.locator("#summary").inner_text()
    check("アイドリング安定度の点数が" in summary and "上がりました" in summary, f"変化の文: {summary!r}")
    check("改善" in page.locator("#tables").inner_text(), "表に改善と出る")
    page.locator("#hear-base").click()
    page.wait_for_timeout(600)
    check(page.locator("#hear-base").get_attribute("aria-pressed") == "true" and page.locator("#slots :checked").get_attribute("value") == "base", "Before を聞くと計器も Before に変わる")
    # 計器に Before が出ているあいだは、気筒の選び直しも Before に効く
    b.pause()
    table = page.locator("#tables").inner_text
    peaks = lambda: re.search(r"最高回転 rpm\s+([\d,]+)\s+([\d,]+)", table()).groups()
    before, after = peaks()
    page.locator("#kinds label:has([value=four])").click()
    b.until("document.getElementById('formula').textContent.includes('÷ 4 気筒')")
    check(peaks()[1] == after and peaks()[0] != before, f"Before の気筒だけを選び直せる {before} → {peaks()[0]}、After {after}")
    warning = page.locator("#summary .warn")
    check("気筒の選択が違う" in warning.inner_text() and table().count("比較不可") == 6, f"気筒が違えば比べない: {warning.inner_text()!r}")
    b.tidy("気筒が違う比較")
    page.locator("#kinds label:has([value=single])").click()
    b.until("document.getElementById('formula').textContent.includes('÷ 1 気筒')")
    check(not warning.count() and "比較不可" not in table() and "改善" in table(), "気筒をそろえると、また比べる")
    page.locator("#hear-now").click()
    page.wait_for_timeout(300)
    check(page.locator("#hear-now").get_attribute("aria-pressed") == "true", "After に切り替わる")
    b.pause()
    b.tidy("比べた画面")
    b.shot("versus", full=True)
    page.locator("#forget").click()
    page.wait_for_selector("#keep:not([hidden])")
    page.reload()
    page.wait_for_timeout(500)
    check(page.locator("#kept").is_hidden(), "消した基準は、開き直しても戻らない")


def halved(b: Bench):
    """同じ音どうしで After だけ倍率を 1/2 にしても、改善と言わないか"""
    print(f" {b.view} 倍率の違う比較")
    page = b.page
    name = "アイドリング不整脈と軽度失火"
    b.demo(name)
    page.locator("#keep").click()
    page.locator("#next").click()
    b.demo(name)
    page.wait_for_selector("#duel:not([hidden])", timeout=90_000)
    b.pause()
    table = page.locator("#tables").inner_text
    warning = page.locator("#summary .warn")
    check(not warning.count() and table().count("±0") == 12, "同じ設定なら、差は ±0")
    page.locator("#match summary").click()

    def half():
        page.locator('#octaves label:has([value="-1"])').click()
        b.until("document.querySelector('#octaves :checked').value === '-1'")
        page.wait_for_timeout(300)

    half()
    text = table()
    check("倍率の選択が違う" in warning.inner_text(), f"倍率が違うと知らせる: {warning.inner_text()!r}")
    check(text.count("比較不可") == 6 and not re.search("改善|悪化", text) and re.search(r"爆発リズム均一性\s+—\s+—\s+比較不可", text), "倍率が違えば、改善とも悪化とも言わず、点数も並べない")
    b.tidy("倍率が違う比較")
    if SHOTS:
        page.locator("#versus").screenshot(path=SHOTS / f"{b.view}-halved.png")
    page.locator('#slots label:has([value="base"])').click()
    page.wait_for_timeout(300)
    b.pause()
    half()
    check(not warning.count() and table().count("±0") == 12, "倍率をそろえると、また比べる")
    page.locator("#forget").click()


# カルテの、音割れの注意を書く帯に、その枠の色があるか
STAMP = """async src => {
  const image = new Image()
  image.src = src
  await image.decode()
  const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  const { data } = ctx.getImageData(520, 124, 1024, 54)
  let amber = 0
  for (let i = 0; i < data.length; i += 4) amber += data[i] === 249 && data[i + 1] === 115 && data[i + 2] === 22
  return { size: [image.width, image.height], amber }
}"""


def karte(b: Bench, folder: pathlib.Path, name: str) -> int:
    """カルテを保存し、書き出された PNG の注意の帯にある枠の色の画素を数える"""
    with b.page.expect_download() as download:
        b.page.locator("#save").click()
    png = folder / f"{name}.png"
    download.value.save_as(png)
    if SHOTS:
        (SHOTS / f"{b.view}-{name}.png").write_bytes(png.read_bytes())
    found = b.page.evaluate(STAMP, "data:image/png;base64," + base64.b64encode(png.read_bytes()).decode())
    check(found["size"] == [1600, 900], f"カルテは 1600×900 {found['size']}")
    return found["amber"]


def clipped(b: Bench, light: pathlib.Path, heavy: pathlib.Path, folder: pathlib.Path):
    print(f" {b.view} 音割れ")
    page = b.page
    b.open(light)
    check(b.kind() == "triple" and "音割れしています" in page.locator("#notes").inner_text(), "軽い音割れは、注意を添えて測る")
    b.seek(0.3)
    near(b.rpm(), 1150, 0.03, "軽い音割れのアイドリング")
    check(page.locator("#checks li", has_text="良好").count() == 3, "軽い音割れでは、破裂音のほかの 3 項目は良好のまま")
    page.locator("#bike").fill("")
    check(karte(b, folder, "karte-light") > 1000, "軽い音割れの注意が PNG にある")

    page.locator("#keep").click()
    b.open(heavy)
    warning = page.locator("#notes .warn")
    check("音割れがひどい" in warning.inner_text() and "録り直し" in warning.inner_text() and warning.is_visible(), f"重度の音割れ: {warning.inner_text()!r}")
    check(page.locator("#checks li", has_text="判定保留").count() == 4 and not re.search("良好|様子見|要点検", page.locator("#checks").inner_text()), "4 項目とも判定保留")
    check(page.evaluate("Math.max(...[...document.querySelectorAll('.grade')].map(e => e.offsetHeight))") < 40, "「判定保留」が 1 行に収まる")
    check(page.locator(".engine").is_hidden() and page.locator("#match").is_hidden(), "気筒の推定を見せない")
    b.seek(0.3)
    check(b.rpm() == 0 and "保留" in page.locator("#formula").inner_text(), "回転数を出さない")
    check(page.locator("#bands b").all_inner_texts() == ["—"] * 4 and "判定保留" in page.locator("#voice").inner_text(), "音質も保留")
    b.tidy("重度の音割れの画面")
    b.shot("clipped", full=True)
    page.wait_for_selector("#duel:not([hidden])", timeout=90_000)
    text = page.locator("#tables").inner_text()
    check("After の録音は音割れがひどく" in page.locator("#summary .warn").inner_text() and text.count("比較不可") == 12 and not re.search("改善|悪化", text), "軽い音割れの Before とも比べない")
    check(page.locator("#replace").is_hidden(), "基準を、比べられない音で上書きさせない")
    b.tidy("重度の音割れとの比較")
    if SHOTS:
        page.locator("#versus").screenshot(path=SHOTS / f"{b.view}-versus-heavy.png")
    page.locator("#forget").click()
    check(page.locator("#keep").is_hidden() and "基準（Before）にできません" in page.locator("#promise").inner_text(), "比べられない音を基準にさせない")
    b.shot("clipped-alone", full=True)
    check(karte(b, folder, "karte-heavy") > 1000, "重度の音割れの注意が PNG にある")
    page.locator("#bike").fill("CB <b>400</b> SUPER FOUR")
    check(karte(b, folder, "karte-heavy-named") > 1000, "車名を入れても、注意が PNG にある")


def squeezed(b: Bench, plain: list[pathlib.Path], crushed: list[pathlib.Path], folder: pathlib.Path):
    """割れたあとに音量を下げ、低いビットレートで圧縮した録音も止めるか。割れていない録音は、圧縮しても止めないか"""
    print(f" {b.view} 圧縮した録音")
    page = b.page
    page.locator("#bike").fill("")
    for file in plain:
        b.open(file)
        check(b.kind() == "triple" and "音割れ" not in page.locator("#notes").inner_text() and page.locator("#keep").is_visible(), f"{file.name}: 割れていなければ、圧縮しても測る")
        check(page.locator("#checks li", has_text="良好").count() == 4, f"{file.name}: 4 項目とも良好のまま")
        check(karte(b, folder, "karte-" + file.name.replace(".", "-")) == 0, f"{file.name}: PNG に注意が無い")
    for file in crushed:
        b.open(file)
        warning = page.locator("#notes .warn")
        check(warning.count() == 1 and warning.is_visible() and "音割れがひどい" in warning.inner_text(), f"{file.name}: 音割れの警告が出る")
        check(page.locator("#checks li", has_text="判定保留").count() == 4 and page.locator(".engine").is_hidden(), f"{file.name}: 気筒も診断も保留する")
        check(page.locator("#keep").is_hidden() and page.locator("#replace").is_hidden() and "基準（Before）にできません" in page.locator("#promise").inner_text(), f"{file.name}: 基準に保存させない")
        check(karte(b, folder, "karte-" + file.name.replace(".", "-")) > 1000, f"{file.name}: PNG に注意がある")
        b.tidy(f"{file.name} の画面")
    b.shot("crushed", full=True)


def upload(b: Bench, file: pathlib.Path, folder: pathlib.Path):
    print(f" {b.view} WAV とカルテ")
    page = b.page
    page.locator("#file").set_input_files(str(file))
    b.wait_result()
    check(page.locator("#title").inner_text() == file.name, "ファイル名が出る")
    check(b.kind() == "triple", f"3 気筒の WAV {b.kind()}")
    b.seek(0.3)
    near(b.rpm(), 1150, 0.03, "WAV のアイドリング")
    page.locator(".method summary").click()
    b.tidy("測り方と限界")
    b.shot("method", full=True)
    page.locator("#bike").fill("CB <b>400</b> SUPER FOUR")
    check(karte(b, folder, "karte") == 0, "割れていない録音の PNG には、注意が無い")
    # 結果を見ている所へ開けないファイルを落としても、結果は消えない
    page.locator("#file").set_input_files({"name": "memo.wav", "mimeType": "audio/wav", "buffer": b"not a sound"})
    b.until("document.getElementById('trouble').textContent.includes('開けませんでした')")
    check(page.locator("#result").is_visible(), "開けないファイルを断ったあとも、前の結果が残る")
    b.tidy("結果の上に理由を出した画面")
    # 開けないファイルと空のファイルは、理由を出してはじめの画面へ戻る
    page.locator("#again").click()
    for name, data, word in [("memo.wav", b"not a sound", "開けませんでした"), ("empty.mp3", b"", "空です")]:
        page.locator("#file").set_input_files({"name": name, "mimeType": "audio/wav", "buffer": data})
        b.until(f"document.getElementById('trouble').textContent.includes('{word}')")
        check(page.locator("#start").is_visible(), f"{name}: {page.locator('#trouble').inner_text()}")
        b.tidy(f"{name} を断った画面")


def microphone(browser, url: str, view: str):
    print(f" {view} 録音")
    page, trouble = open_page(browser, url, view)
    b = Bench(page, view, trouble)
    page.locator("#rec").click()
    b.until("document.getElementById('trouble').textContent")
    check("許可されていません" in page.locator("#trouble").inner_text(), "マイクを断られたら案内を出す")
    b.tidy("マイクを断られた画面")
    check(not trouble, f"困りごとなし {trouble or ''}")
    page.context.close()

    page, trouble = open_page(browser, url, view, permissions=["microphone"])
    b = Bench(page, view, trouble)
    page.locator("#rec").click()
    page.wait_for_selector("#record:not([hidden])")
    check(page.locator("#stop").is_disabled(), "5 秒までは終えられない")
    b.until("parseFloat(document.getElementById('clock').textContent) > 3")
    b.tidy("録音中の画面")
    b.shot("record")
    b.until("parseFloat(document.getElementById('clock').textContent) > 7")
    page.locator("#stop").click()
    b.wait_result()
    b.seek(0.4)
    near(b.rpm(), 1300, 0.03, "録音のアイドリング")
    page.locator("#again").click()
    page.locator("#rec").click()
    page.wait_for_selector("#record:not([hidden])")
    page.locator("#quit").click()
    check(page.locator("#start").is_visible(), "録音をやめたらはじめの画面へ戻る")
    check(not trouble, f"困りごとなし {trouble or ''}")
    page.context.close()


def main():
    if SHOTS:
        SHOTS.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        folder = pathlib.Path(temp)
        lock_everywhere(folder)
        triple, light, heavy = [wav(folder / f"{name}.wav", angles=[0, 240, 480], idle=1150, peak=8000, seed=6, gain=gain) for name, gain in [("triple", 1), ("light", 6), ("heavy", 35)]]
        # ひどく割れたあとに音量を下げ、頭が ±1 に届かなくなった録音を、低いビットレートで圧縮する
        loud = ffmpeg(triple, folder / "loud.wav", "-af", "volume=35", "-c:a", "pcm_s16le")
        quiet = ffmpeg(loud, folder / "quiet.wav", "-af", "volume=0.12", "-c:a", "pcm_s16le")
        plain, crushed = [[ffmpeg(source, folder / f"{word}-{name}", "-b:a", name[:3]) for name in ("48k.mp3", "64k.mp3", "48k.m4a")] for word, source in (("plain", triple), ("crushed", quiet))]
        # にせのマイク。ずっとアイドリングの 4 気筒
        mic = wav(folder / "mic.wav", angles=[0, 180, 360, 540], idle=1300, peak=6000, seed=8, seconds=20, revs=[])
        flags = ["--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={mic}"]
        for view in sys.argv[2:] or VIEWS:
            with site() as url, chrome(*flags, wait=3000) as browser:
                print(view)
                page, trouble = open_page(browser, url, view)
                b = Bench(page, view, trouble)
                all_demos(b)
                switch(b)
                versus(b, url)
                halved(b)
                clipped(b, light, heavy, folder)
                squeezed(b, plain, crushed, folder)
                upload(b, triple, folder)
                check(not trouble, f"例外・コンソールの警告・外部通信なし {trouble or ''}")
                page.context.close()
                microphone(browser, url, view)
    print(f"\n失敗 {len(failures)} 件", *failures, sep="\n  ")
    sys.exit(bool(failures))


if __name__ == "__main__":
    main()
