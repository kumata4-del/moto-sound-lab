"""実 Chrome で docs/ を開くための道具。PC 全体で同時に 1 本だけ動くよう、共有ロックを取ってから起動する。"""
import contextlib
import ctypes
import functools
import http.server
import os
import pathlib
import threading
from ctypes import wintypes

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
# 別の worktree から動かしても同じロックを取り合うよう、ROOT からたどらずに決め打ちする
LOCK = pathlib.Path(os.environ.get("CHROME_LOCK") or r"C:\Users\kumat\orca\projects\.chrome_webgl.lock")
VIEWS = {"pc": (1440, 900), "tate": (390, 844), "yoko": (844, 390)}


@contextlib.contextmanager
def chrome_lock(wait: float = 540):
    """この PC のほかの案件と共有しているロック（先頭の 1 バイト）。wait 秒待っても空かなければ TimeoutError

    msvcrt.locking と同じ範囲を取り合うが、空きを見に行くのを繰り返さず、OS の待ち行列に並ぶ。先着順になり、待つ間の負荷も無い。
    """
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.restype = kernel.CreateEventW.restype = wintypes.HANDLE
    READ_WRITE, SHARE_ALL, OPEN_ALWAYS, OVERLAPPED_IO = 0xC0000000, 7, 4, 0x40000000
    EXCLUSIVE, PENDING, TIMED_OUT = 2, 997, 258
    file = wintypes.HANDLE(kernel.CreateFileW(str(LOCK), READ_WRITE, SHARE_ALL, None, OPEN_ALWAYS, OVERLAPPED_IO, None))
    event = wintypes.HANDLE(kernel.CreateEventW(None, True, False, None))
    # Internal, InternalHigh, Offset, OffsetHigh, hEvent
    place = (ctypes.c_void_p * 4)(None, None, None, event.value)
    try:
        if not kernel.LockFileEx(file, EXCLUSIVE, 0, 1, 0, place):
            if ctypes.get_last_error() != PENDING:
                raise ctypes.WinError(ctypes.get_last_error())
            if kernel.WaitForSingleObject(event, int(wait * 1000)) == TIMED_OUT:
                kernel.CancelIo(file)
                kernel.WaitForSingleObject(event, 0xFFFFFFFF)
                raise TimeoutError("ほかの案件が Chrome を使っている")
        yield
    finally:
        # 閉じればロックも外れる
        kernel.CloseHandle(file)
        kernel.CloseHandle(event)


class Quiet(http.server.SimpleHTTPRequestHandler):
    # Windows のレジストリ次第で .js が text/plain になるので、ここで決める
    extensions_map = http.server.SimpleHTTPRequestHandler.extensions_map | {".js": "text/javascript", ".woff2": "font/woff2"}

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 64


@contextlib.contextmanager
def site(folder: pathlib.Path = ROOT / "docs"):
    server = Server(("127.0.0.1", 0), functools.partial(Quiet, directory=str(folder)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/"
    finally:
        server.shutdown()


@contextlib.contextmanager
def chrome(*args: str, wait: float = 540):
    with chrome_lock(wait), sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", args=list(args))
        try:
            yield browser
        finally:
            browser.close()


def open_page(browser, url: str, view: str, **options):
    """ページと、そこで起きた困りごと（例外・コンソールの警告とエラー・失敗した通信・外部への通信）の一覧を返す"""
    width, height = VIEWS[view]
    phone = view != "pc"
    context = browser.new_context(
        viewport={"width": width, "height": height}, device_scale_factor=2 if phone else 1, is_mobile=phone, has_touch=phone, locale="ja-JP", **options
    )
    page = context.new_page()
    trouble: list[str] = []
    page.on("pageerror", lambda e: trouble.append(f"例外: {e}"))
    page.on("console", lambda m: m.type in ("error", "warning") and trouble.append(f"{m.type}: {m.text}"))
    page.on("requestfailed", lambda r: trouble.append(f"失敗: {r.url}"))
    page.on("request", lambda r: r.url.startswith((url, "blob:", "data:")) or trouble.append(f"外部: {r.url}"))
    page.goto(url)
    return page, trouble
