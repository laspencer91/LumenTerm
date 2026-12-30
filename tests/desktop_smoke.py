"""Run against a built Windows app. Requires Python 3.10+, websockets>=15 and Pillow.

    python tests/desktop_smoke.py src-tauri/target/debug/lumenterm.exe

The app uses an isolated WebView2 profile. Only the final request to launch
the Windows default app is mocked, so this test does not open a browser.
"""

import argparse
import base64
import ctypes
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.request import build_opener, ProxyHandler

from PIL import Image, ImageDraw
from websockets.sync.client import connect


ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".work"


def wait_for(message, probe, timeout=15):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = probe()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for {message}")


def fixtures(folder):
    # A raw byte consumer, like an interactive terminal client. Capture the
    # complete input burst to catch an extra Enter after the line feed.
    (folder / "input.cjs").write_text("""
const fs = require('node:fs')
const chunks = []
process.stdin.setRawMode(true)
process.stdin.on('data', b => {
  chunks.push(b)
  if (chunks.length === 1) setTimeout(() => {
    fs.writeFileSync('keys.bin', Buffer.concat(chunks))
    process.exit()
  }, 150)
})
fs.writeFileSync('keys.ready', 'ready')
setTimeout(() => process.exit(1), 10000)
""", encoding="utf-8")
    (folder / "Path with space").mkdir()
    # An identifiable raster with known dimensions. The PNG is never sent to CDP.
    image = Image.new("RGB", (480, 200))
    draw = ImageDraw.Draw(image)
    for y in range(200):
        draw.line((0, y, 480, y), (40 + y, 40 + y // 3, 110 + y // 6))
    draw.ellipse((298, 54, 378, 134), fill="#ffd394")
    draw.polygon([(0, 76), (150, 157), (240, 76), (370, 158),
                  (480, 95), (480, 200), (0, 200)], fill="#493771")
    draw.polygon([(0, 93), (100, 152), (151, 125), (310, 180),
                  (480, 110), (480, 200), (0, 200)], fill="#231f45")
    image.save(folder / "sunset.png")
    image.save(folder / "second pass.png")
    image.save(folder / "working.png")
    (folder / "notes.md").write_text(
        "# Build notes\n\n| Target | State |\n|--|--|\n| Windows | Ready |\n\n"
        "[Release notes](https://example.invalid/release)\n\n" +
        "".join(f"Build note {i}. More details about this release.\n\n" for i in range(100)),
        encoding="utf-8",
    )
    (folder / "report.html").write_text(
        "<h1>Build report</h1><p>All checks passed</p>"
        "<script>document.documentElement.dataset.unsafe = 1</script>"
        '<a href="javascript:void(0)">Unsafe</a>',
        encoding="utf-8",
    )
    # Put real, existing documents in scrollback, both as plain paths and as
    # terminal hyperlinks with labels that do not expose their file extensions.
    paths = [r".\notes.md", r".\report.html"]
    paths.extend(f"\x1b]8;;{(folder / name).as_uri()}\x07Read {label}\x1b]8;;\x07"
                 for name, label in [("notes.md", "the notes"), ("report.html", "the report")])
    (folder / "documents.txt").write_text("\n".join(paths * 32), encoding="ascii")


def page_url(process, port):
    if process.poll() is not None:
        raise RuntimeError(f"App exited with status {process.returncode}")
    http = build_opener(ProxyHandler({}))
    try:
        with http.open(f"http://127.0.0.1:{port}/json/list", timeout=1) as response:
            for page in json.load(response):
                if page["type"] == "page" and "tauri.localhost" in page["url"]:
                    return page["webSocketDebuggerUrl"]
    except (OSError, ValueError):
        pass


def close_app(process):
    # Ask the test window to close first so the normal child shutdown path runs.
    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def close_window(hwnd, _):
        pid = ctypes.c_ulong()
        handle = ctypes.c_void_p(hwnd)
        ctypes.windll.user32.GetWindowThreadProcessId(handle, ctypes.byref(pid))
        if pid.value == process.pid:
            ctypes.windll.user32.PostMessageW(handle, 0x10, 0, 0)  # WM_CLOSE
        return True

    if process.poll() is None:
        ctypes.windll.user32.EnumWindows(close_window, 0)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=5)


class Desktop:
    def __init__(self, ws):
        self.ws = ws
        self.serial = 0

    def cdp(self, method, **params):
        self.serial += 1
        self.ws.send(json.dumps(dict(id=self.serial, method=method, params=params)))
        while True:
            packet = json.loads(self.ws.recv(timeout=10))
            if packet.get("id") == self.serial:
                if "error" in packet:
                    raise RuntimeError(packet["error"])
                return packet["result"]

    def js(self, expression):
        result = self.cdp("Runtime.evaluate", expression=expression, returnByValue=True)
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"])
        return result["result"].get("value")

    def until(self, expression, timeout=15):
        return wait_for(expression, lambda: self.js(expression), timeout)

    def capture(self, name):
        data = self.cdp("Page.captureScreenshot", format="png")["data"]
        path = WORK / f"{name}.png"
        path.write_bytes(base64.b64decode(data))
        print(path, flush=True)

    def key(self, key, code, vk, modifiers=0):
        for event in ("rawKeyDown", "keyUp"):
            self.cdp("Input.dispatchKeyEvent", type=event, key=key, code=code,
                     modifiers=modifiers, windowsVirtualKeyCode=vk)

    def shortcut(self, letter):
        self.key(letter, "Key" + letter, ord(letter), 10)  # Ctrl+Shift

    def enter(self, command):
        self.until("!!document.querySelector('.pane.active .xterm-helper-textarea')")
        self.js("document.querySelector('.pane.active .xterm-helper-textarea').focus()")
        self.cdp("Input.insertText", text=command)
        self.key("Enter", "Enter", 13)

    def click(self, selector, ctrl=False):
        x, y = self.until("""(() => {
          const el = [...document.querySelectorAll(%s)].find(n => n.offsetWidth);
          if (!el) return;
          el.scrollIntoView({block:'nearest'});
          // The bounding box of a wrapped link can be centered in empty space.
          const b = [...el.getClientRects()].at(-1);
          if (b.width && b.height) return [b.x+b.width/2,b.y+b.height/2];
        })()""" % json.dumps(selector))
        self.click_at(x, y, ctrl)

    def click_at(self, x, y, ctrl):
        for event in ("mouseMoved", "mousePressed", "mouseReleased"):
            self.cdp("Input.dispatchMouseEvent", type=event, button="left",
                     x=x, y=y, clickCount=1, modifiers=2 if ctrl else 0)

    def wheel(self, steps):
        area = self.js("""(() => {
          const r = document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
          return {x:r.left+40, y:r.top+40};
        })()""")
        self.cdp("Input.dispatchMouseEvent", type="mouseMoved", **area)
        for _ in range(abs(steps)):
            self.cdp("Input.dispatchMouseEvent", type="mouseWheel", deltaX=0,
                     deltaY=120 if steps > 0 else -120, **area)


# Tauri's invoke is read-only. Stub the one outbound request at the last
# frontend boundary, preserving normal event handling and the real PTY.
OBSERVE = """
(() => {
  const request = window.fetch.bind(window);
  window.smoke = { writes: 0, opens: [], previews: [], acked: 0, resizes: 0 };
  window.fetch = (url, opts) => {
    if (typeof url === 'string' && url.includes('://ipc.localhost/')) {
      const cmd = new URL(url).pathname;
      if (cmd === '/write_session') smoke.writes++;
      if (cmd === '/ack_session') smoke.acked += JSON.parse(opts.body).bytes;
      if (cmd === '/resize_session') smoke.resizes++;
      if (cmd === '/preview_file') smoke.previews.push(JSON.parse(opts.body).target);
      if (cmd === '/open_target') {
        smoke.opens.push(JSON.parse(opts.body));
        return Promise.resolve(new Response('null', {
          headers:{'Tauri-Response':'ok','Content-Type':'application/json'}
        }));
      }
    }
    return request(url, opts);
  };
})()
"""


NO_PREVIEW = "![...document.querySelectorAll('.preview-host .preview')].some(p => p.offsetWidth)"
RASTER = "document.querySelector('.preview-host .raster img')?.naturalWidth === 480"
MARKDOWN = "document.querySelector('.preview-host .preview-doc table')?.innerText.includes('Ready')"
HTML = "document.querySelector('.preview-host .preview-doc')?.innerText.includes('Build report')"


def terminal_link(app, target):
    """Find a WebGL text link by hovering actual output cells, not internal JS objects."""
    left, top, height = app.js("""(() => {
      const b = document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
      return [b.left,b.top,b.height];
    })()""")
    x = left + 31

    def locate():
        for row in range(int(height) - 7, 0, -11):
            y = top + row
            app.cdp("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y)
            if app.js("document.querySelector('footer .status').innerText").endswith(target):
                return x, y

    return wait_for(f"terminal link {target}", locate, timeout=6)


def verify_document_policy(app, folder):
    before = app.js("smoke.previews.length")
    app.enter("[Console]::WriteLine((Get-Content -Raw -LiteralPath .\\documents.txt))")
    # Do not rely on a sleep to decide whether the shell has rendered its output.
    terminal_link(app, r".\notes.md")
    terminal_link(app, (folder / "report.html").as_uri())
    time.sleep(0.35)
    app.wheel(-8)
    app.until("""(() => {
      const bar = document.querySelector('.pane.active .scrollbar.vertical');
      return bar.querySelector('.slider').getBoundingClientRect().bottom < bar.getBoundingClientRect().bottom;
    })()""")
    app.wheel(12)
    time.sleep(0.4)
    unexpected = app.js(f"smoke.previews.slice({before})")
    assert not unexpected, f"Unexpected reads before a click: {unexpected}"
    assert app.js(NO_PREVIEW)

    # Check both paths and OSC 8 labels for each type. Every click must issue
    # exactly the corresponding file read without creating a new shell.
    for name, ready in [("notes.md", MARKDOWN), ("report.html", HTML)]:
        for target in [".\\" + name, (folder / name).as_uri()]:
            x, y = terminal_link(app, target)
            before = app.js("smoke.previews.length")
            app.click_at(x, y, False)
            app.until(f"smoke.previews.slice({before}).includes({json.dumps(target)})")
            app.until(ready)
            assert app.js("document.querySelectorAll('.pane').length === 1")
        if name == "notes.md":
            app.capture("desktop-markdown")
            app.click(".preview-host .preview-doc a", ctrl=True)
            app.until("smoke.opens[1]?.target === 'https://example.invalid/release'")
        else:
            assert app.js("""!document.documentElement.dataset.unsafe &&
                !document.querySelector('.preview-doc script,.preview-doc [href^="javascript:"]')""")
            app.capture("desktop-html")
    app.shortcut("I")
    app.until(NO_PREVIEW)
    app.click("footer button.auto")
    app.until("!document.querySelector('footer button.auto.on')")
    before = app.js("smoke.previews.length")
    app.enter(r"term preview .\notes.md")
    app.until(f"smoke.previews.length > {before}")
    app.until(MARKDOWN)
    app.click("footer button.auto")
    app.until("!!document.querySelector('footer button.auto.on')")


def verify_replies(app, folder, binary, session):
    """Replay the two CLI transports through the real executable and session pipe."""
    helper = [str(binary), "--reply", session]
    # Keep an actual file open and scrolled. Output must leave both the
    # mounted reader and its position intact, even if more than one item arrives.
    app.js("smoke.reader = document.querySelector('.preview-doc'); smoke.reader.scrollTop = 680")
    app.until("smoke.reader.scrollTop === 680")
    reading = "smoke.reader === document.querySelector('.preview-doc') && smoke.reader.scrollTop === 680"
    app.enter("Write-Output ('.\\wor' + 'king.png')")
    app.until("document.querySelector('.preview-new')?.textContent.trim() === '1 new'")
    assert app.js(reading), "Image output interrupted a document"
    spaced = (folder / "Path with space").as_posix()
    notify = {
        "type": "agent-turn-complete",
        "cwd": str(folder),
        "last-assistant-message": (
            "## Render checks\n\n| Pass | Status |\n|---|---|\n| Shadows | Complete |\n\n"
            f"[View the final render](./sunset.png)\n\nFolder: {spaced}"
        ),
    }
    subprocess.run([*helper, json.dumps(notify)], timeout=8, check=True)
    app.until("document.querySelector('.preview-new')?.textContent.trim() === '2 new'")
    assert app.js(reading), "Agent output interrupted a document"
    app.capture("desktop-reading")
    app.click(".preview-new")
    app.until(RASTER)
    app.click('button[title="Previous preview"]')
    app.until(MARKDOWN)
    app.until("document.querySelector('.preview-doc')?.scrollTop === 680")
    app.click(".preview-new")
    app.until("document.querySelector('.preview-host .preview-doc table')?.innerText.includes('Shadows')")
    assert app.js("!document.querySelector('.preview-new')")
    loaded = """(() => {
      const img = document.querySelector('.preview-host .preview-doc .preview-image');
      return img?.naturalWidth === 480 && img.naturalHeight === 200 && img.clientWidth;
    })()"""
    app.until(loaded)
    app.capture("desktop-codex-reply")
    app.click(".preview-host .preview-doc a", ctrl=True)
    app.until("smoke.opens[2]?.target === './sunset.png'")
    assert app.js("smoke.opens[2].cwd") == str(folder), "Wrong directory for reply link"

    app.click(".preview-host .preview-doc a[title$='Path with space']", ctrl=True)
    app.until("smoke.opens[3]?.target === " + json.dumps(spaced))

    stop = {
        "hook_event_name": "Stop",
        "cwd": str(folder),
        "last_assistant_message": f"## Lighting pass\n\n![Sunset](<{folder / 'second pass.png'}>)",
    }
    subprocess.run(helper, input=json.dumps(stop).encode(), timeout=8, check=True)
    app.until("!!document.querySelector('.preview-new')")
    assert app.js("document.querySelector('.preview-doc table')?.innerText.includes('Shadows')")
    app.click(".preview-new")
    app.until("document.querySelector('.preview-host .preview-doc h2')?.innerText.includes('Lighting')")
    app.until(loaded)
    app.capture("desktop-claude-reply")
    stop["last_assistant_message"] = "## Review\n\nSaved the result to `./sunset.png`."
    app.shortcut("I")
    app.until(NO_PREVIEW)
    subprocess.run(helper, input=json.dumps(stop).encode(), timeout=8, check=True)
    app.until("document.querySelector('.preview-host .preview-doc h2')?.innerText.includes('Review')")
    app.until(loaded)
    assert app.js("document.querySelector('.preview-doc p').lastElementChild.matches('img:last-child') && "
                  "document.querySelector('.preview-doc p').lastChild.nodeName === 'IMG'")
    assert app.js("document.querySelectorAll('.pane').length === 1")


def verify_preview_placement(app, session, width, height, resizes):
    # Compare actual rectangles as well as IPC. A floating preview should not
    # trigger a transient PTY resize, even if the layout subsequently recovers.
    def position(side, pinned):
        app.until(f"""(() => {{
          const host = document.querySelector('.preview-host .preview');
          if (!host || host.closest('.pane') || !host.offsetWidth) return false;
          const p = host.getBoundingClientRect();
          const t = document.querySelector('.pane.active').getBoundingClientRect();
          if (p.width < 100 || p.height < 100) return false;
          if ({json.dumps(side)} === 'bottom') return p.top >= t.bottom - 1 && t.height < {height} - 50;
          if ({json.dumps(pinned)}) return p.left >= t.right - 1 && t.width < {width} - 50;
          return p.left > t.left && p.left < t.right && p.right > t.left + t.width * .8 &&
                 t.width === {width} && t.height === {height};
        }})()""")
        app.until("document.querySelector('.pane.active').dataset.id === " + json.dumps(session))
        app.until("document.activeElement === document.querySelector('.pane.active .xterm-helper-textarea')")
        app.until(RASTER)

    position("right", False)
    assert app.js("smoke.resizes") == resizes, "The floating preview resized the terminal"
    app.capture("desktop-image")
    # Exercise the actual drag target on the floating pane. This should affect
    # only its width, and moving it to another edge should preserve that width.
    x, y, initial = app.js("""(() => {
        const h = document.querySelector('.preview-divider').getBoundingClientRect();
        return [h.x+2,h.y+20,document.querySelector('.preview-host').offsetWidth];
    })()""")
    app.cdp("Input.dispatchMouseEvent", type="mousePressed", button="left", x=x, y=y, clickCount=1)
    app.cdp("Input.dispatchMouseEvent", type="mouseMoved", buttons=1, x=x-50, y=y)
    app.cdp("Input.dispatchMouseEvent", type="mouseReleased", button="left", x=x-50, y=y, clickCount=1)
    app.until(f"document.querySelector('.preview-host').offsetWidth > {initial + 45}")
    position("right", False)
    assert app.js("smoke.resizes") == resizes
    resized = app.js("document.querySelector('.preview-host').offsetWidth")
    for title, side, pinned in [
        ("Pin preview as a split", "right", True),
        ("Move preview to bottom", "bottom", True),
        ("Move preview to right", "right", True),
        ("Float preview over workspace", "right", False),
    ]:
        app.click(f'.preview-host button[title^="{title}"]')
        position(side, pinned)
        if side == "bottom":
            app.capture("desktop-bottom")
            app.click('.preview-host button[title="Toggle large preview"]')
            app.until("document.querySelector('.preview.large')?.offsetHeight === document.querySelector('main').offsetHeight - 2")
            app.key("Escape", "Escape", 27)
            position(side, pinned)
        else:
            assert app.js("document.querySelector('.preview-host').offsetWidth") == resized
    assert app.js("smoke.resizes") > resizes, "Pinning did not resize the PTY"
    assert app.js("document.querySelectorAll('.pane').length === 1")


def check_scrollbars(app, count):
    # xterm's custom scroll layer must be the only one occupying a gutter.
    panes = app.js("""Array.from(document.querySelectorAll('.pane > div:has(> .xterm)'))
        .filter(host => host.offsetWidth).map(host => {
          const viewport = host.querySelector('.xterm-viewport');
          const grid = host.querySelector('.xterm-screen').getBoundingClientRect();
          const box = host.getBoundingClientRect();
          const bar = host.querySelector('.xterm-scrollable-element > .scrollbar.vertical');
          return {native:viewport.offsetWidth - viewport.clientWidth,
                  overflow:getComputedStyle(viewport).overflowY,
                  gutter:box.right - grid.right, bar:bar.offsetWidth,
                  bottom:box.bottom - grid.bottom};
        })""")
    assert len(panes) == count, panes
    for pane in panes:
        assert pane["native"] == 0 and pane["overflow"] == "hidden", pane
        assert pane["bottom"] >= -0.5, pane
        assert pane["gutter"] + 0.5 >= pane["bar"] > 0, pane


NEWLINE_TOGGLE = ".settings button[data-pref=newline]"


def set_newline(app, enabled):
    app.key(",", "Comma", 188, 2)
    app.until("!!document.querySelector(" + json.dumps(NEWLINE_TOGGLE) + ")")
    checked = "document.querySelector(" + json.dumps(NEWLINE_TOGGLE) + ").getAttribute('aria-checked')"
    assert app.js(checked) == str(not enabled).lower()
    app.click(NEWLINE_TOGGLE)
    app.until(checked + " === " + json.dumps(str(enabled).lower()))
    app.until("JSON.parse(localStorage.getItem('lumen-workspace-v1'))?.shiftEnterNewline === " + json.dumps(enabled))
    app.key("Escape", "Escape", 27)
    app.until("document.activeElement === document.querySelector('.pane.active .xterm-helper-textarea')")


def verify_newline(app, folder):
    output = folder / "multiline.txt"
    app.cdp("Input.insertText", text="'first' | Set-Content multiline.txt")
    app.key("Enter", "Enter", 13, 8)
    app.cdp("Input.insertText", text="'second' | Add-Content multiline.txt")
    time.sleep(0.35)
    assert not output.exists(), "Shift+Enter submitted the first PowerShell command"
    app.key("Enter", "Enter", 13)
    wait_for("two separate PowerShell lines", lambda: output.exists() and
             output.read_text().splitlines() == ["first", "second"])

    app.enter("node .\\input.cjs")
    wait_for("raw terminal reader", lambda: (folder / "keys.ready").exists())
    app.key("Enter", "Enter", 13, 8)
    raw = folder / "keys.bin"
    wait_for("line feed", lambda: raw.exists() and raw.stat().st_size)
    assert raw.read_bytes() == b"\n", raw.read_bytes()

    set_newline(app, False)
    app.cdp("Input.insertText", text="'submitted' | Set-Content off.txt")
    app.key("Enter", "Enter", 13, 8)
    wait_for("disabled shortcut uses Enter", lambda: (folder / "off.txt").exists())
    set_newline(app, True)
    app.shortcut("F")
    app.until("document.activeElement === document.querySelector('.search input')")
    writes = app.js("smoke.writes")
    app.key("Enter", "Enter", 13, 8)
    assert app.js("smoke.writes") == writes, "Find sent a keystroke to the terminal"
    app.key("Escape", "Escape", 27)
    app.until("document.activeElement === document.querySelector('.pane.active .xterm-helper-textarea')")
    print("PASS  Shift+Enter, raw LF, PowerShell multiline, preference and search")


def verify(app, folder, binary):
    app.until("!!document.querySelector('.pane.active .xterm-helper-textarea')", timeout=30)
    app.js(OBSERVE)
    original = app.js("document.querySelector('.pane.active').dataset.id")
    assert original, "Expected a stable session ID"
    time.sleep(1.2)  # allow initial PowerShell profile and prompt to load
    app.capture("desktop-prompt")
    check_scrollbars(app, 1)
    directory = str(folder).replace("'", "''")
    app.enter(f"Set-Location -LiteralPath '{directory}' -ErrorAction Stop; $PID | Set-Content before.txt")
    before = folder / "before.txt"
    wait_for("PowerShell input", lambda: before.exists() and before.stat().st_size)
    app.until("smoke.writes > 0")
    app.until("document.querySelector('footer .cwd').innerText.includes(" +
              json.dumps(folder.name) + ")")
    verify_newline(app, folder)
    width, height, resizes = app.js("""(() => {
      const r = document.querySelector('.pane.active').getBoundingClientRect();
      return [r.width, r.height, smoke.resizes];
    })()""")

    # Split literals so recognition has to use shell output, not the echoed command.
    app.enter("Write-Output ('.\\sun' + 'set.png')")
    app.until("""(() => {
      const img = document.querySelector('.preview-host .preview-image');
      return img?.naturalWidth === 480 && img.naturalHeight === 200 && img.clientWidth;
    })()""")
    target = r".\sunset.png"
    x, y = terminal_link(app, target)
    app.click_at(x, y, True)
    app.until("smoke.opens.length === 1")
    opened = app.js("smoke.opens[0]")
    assert opened["target"] == target and Path(opened["cwd"]) == folder, opened
    verify_preview_placement(app, original, width, height, resizes)
    app.shortcut("I")
    app.until(NO_PREVIEW)
    verify_document_policy(app, folder)
    verify_replies(app, folder, binary, original)
    spaced = (folder / "Path with space").as_posix()
    app.enter("Write-Output ((Resolve-Path '.\\Path with space').Path.Replace('\\','/'))")
    x, y = terminal_link(app, spaced)
    app.click_at(x, y, True)
    app.until("smoke.opens[4]?.target === " + json.dumps(spaced))

    app.click('.preview-host button[title^="Pin preview as a split"]')
    app.until("!!document.querySelector('.preview-host button[title^=\"Float preview over workspace\"]')")
    app.shortcut("D")
    app.until("document.querySelectorAll('.pane .xterm').length === 2")
    app.shortcut("E")
    app.until("document.querySelectorAll('.pane .xterm').length === 3")
    app.until("smoke.resizes > 0")
    time.sleep(1)
    split_session = app.js("document.querySelector('.pane.active').dataset.id")
    assert split_session != original
    review_card = """[...document.querySelectorAll('.preview-host .preview-doc h2')]
        .some(h => h.offsetWidth && h.innerText.includes('Review'))"""
    app.until(review_card)
    assert app.js("document.querySelectorAll('.preview-host .preview').length === 1")
    app.capture("desktop-split")
    check_scrollbars(app, 3)
    for count in (1, 3):
        app.key("Enter", "Enter", 13, 10)
        app.until(f"[...document.querySelectorAll('.pane')].filter(p => p.offsetWidth).length === {count}")
    subprocess.run([str(binary), "--reply", split_session, json.dumps({
        "last-assistant-message": "## From another pane", "cwd": str(folder)
    })], timeout=8, check=True)
    app.until("!!document.querySelector('.preview-new')")
    assert app.js(review_card), "Another pane interrupted a pinned preview"
    app.click(".preview-new")
    app.until("document.querySelector('.preview-doc h2')?.innerText.includes('From another pane')")
    # A second shell in the same tab shares the original preview history.
    app.enter(r"term image .\sunset.png")
    app.until(RASTER)
    app.click('.preview-host button[title="Previous preview"]')
    app.until("document.querySelector('.preview-doc h2')?.innerText.includes('From another pane')")
    app.click('.preview-host button[title="Previous preview"]')
    app.until(review_card)
    app.until("document.querySelector('.pane.active').dataset.id === " + json.dumps(split_session))
    app.shortcut("T")
    app.until("document.querySelectorAll('.tab').length === 2")
    app.until("document.querySelectorAll('.pane .xterm').length === 4")
    app.until(NO_PREVIEW)
    app.shortcut("I")
    app.until("!!document.querySelector('.preview-host.floating .preview-empty')")
    app.shortcut("I")
    app.until(NO_PREVIEW)
    app.key("Tab", "Tab", 9, 2)
    app.until(f"""document.querySelector('.pane[data-id="{original}"]')?.offsetWidth""")
    app.until("document.querySelector('.pane.active').dataset.id === " + json.dumps(split_session))
    app.until(review_card)
    app.click(f'.pane[data-id="{original}"] .xterm-screen')
    app.until(f"document.querySelector('.pane.active').dataset.id === {json.dumps(original)}")
    # More than the Rust output window. A stalled read or missing ACK hangs here.
    baseline = app.js("smoke.acked")
    app.enter("[Console]::WriteLine(('x' * 1024 + [Environment]::NewLine) * 720)")
    app.until(f"smoke.acked > {baseline + 524288}", timeout=30)
    app.enter(f"$PID | Set-Content -LiteralPath '{directory}\\after.txt'")
    after = folder / "after.txt"
    wait_for("surviving shell", lambda: after.exists() and after.stat().st_size)
    assert before.read_bytes() == after.read_bytes(), "Pane restarted its shell"
    # With thousands of lines of history a single wheel notch can move the
    # viewport by several rows while the thumb rounds to the same pixel.
    app.wheel(-24)
    app.until("""(() => {
        const bar = document.querySelector('.pane.active .scrollbar.vertical');
        const thumb = bar.querySelector('.slider').getBoundingClientRect();
        const track = bar.getBoundingClientRect();
        return +getComputedStyle(bar).opacity > 0 && thumb.height > 0 &&
               thumb.top >= track.top && thumb.bottom < track.bottom;
    })()""")
    app.capture("desktop-scrollback")
    app.wheel(26)
    time.sleep(0.3)
    app.shortcut("I")  # hide the rich reply before checking the terminal's own image layer
    app.until(NO_PREVIEW)
    app.enter("Clear-Host")
    app.enter("term inline ('.\\sun' + 'set.png')")
    app.until("""(() => {
        const layer = document.querySelector('.pane.active .xterm-image-layer');
        if (!layer) return false;
        const pixels = layer.getContext('2d').getImageData(0,0,layer.width,layer.height).data;
        for (let i = 3; i < pixels.length; i += 400)
            if (pixels[i] > 0) return true;
        return false;
    })()""")
    app.capture("desktop-inline")
    assert app.js(NO_PREVIEW)
    app.shortcut("I")
    app.until(RASTER)
    app.shortcut("I")
    app.until(NO_PREVIEW)
    previous_reads = app.js("smoke.previews.length")
    app.enter("$file = (Get-Item ('.\\sun' + 'set.png')).FullName.Replace('\\','/'); "
              "[Console]::WriteLine(([string][char]27 + ']8;;file:///' + $file + [char]7 "
              "+ 'View the result' + [char]27 + ']8;;' + [char]7))")
    app.until(f"smoke.previews.slice({previous_reads}).some(t => t.startsWith('file:///') && t.endsWith('/sunset.png'))")
    app.until(RASTER)
    print("PASS  PowerShell, stable reading position, queued previews across panes, click-only docs, explicit preview, "
          "image, Markdown, Ctrl-click, static HTML, Codex and Claude reply "
          "fixtures, splits, tabs, live shell, load, inline image pixels and OSC 8")


def verify_restart(app, folder):
    app.until("document.querySelectorAll('.tab').length === 2", timeout=30)
    app.until("document.querySelectorAll('.pane .xterm').length === 3")
    app.until("document.querySelector('footer .cwd').innerText.includes(" + json.dumps(folder.name) + ")")
    app.until("document.querySelector('.pane.active .pane-title').innerText.includes('PowerShell ·')")
    check_scrollbars(app, 3)
    assert app.js(NO_PREVIEW)
    set_newline(app, True)  # Disabled before exit, restored off.
    app.enter("$PID | Set-Content restart.txt")
    current = folder / "restart.txt"
    wait_for("fresh PowerShell process", lambda: current.exists() and current.stat().st_size)
    assert current.read_bytes() != (folder / "before.txt").read_bytes()
    app.key("Tab", "Tab", 9, 2)
    app.until("document.querySelectorAll('.pane .xterm').length === 4")
    check_scrollbars(app, 1)
    print("PASS  Restart restored two tabs, three panes in the active workspace, directory, "
          "Shift+Enter preference and fresh shells on demand")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--restart", action="store_true",
                        help="Close and reopen the isolated profile to check layout and preference persistence")
    parser.add_argument("--measure", action="store_true",
                        help="Record a fresh-profile start and idle process tree with psutil")
    args = parser.parse_args()
    binary = args.exe.resolve(strict=True)
    WORK.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=WORK, prefix="desktop-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        fixtures(folder)
        run_window(binary, folder, args, reopening=False)
        if args.restart:
            run_window(binary, folder, args, reopening=True)


def run_window(binary, folder, args, reopening):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    flags = f"--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}"
    env = dict(os.environ, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=flags,
               WEBVIEW2_USER_DATA_FOLDER=str(folder / "profile"))
    started = time.perf_counter()
    process = subprocess.Popen([str(binary)], cwd=ROOT, env=env)
    try:
        url = wait_for("WebView2 target", lambda: page_url(process, port), timeout=30)
        with connect(url, proxy=None, max_size=20_000_000) as ws:
            app = Desktop(ws)
            try:
                if args.measure and not reopening:
                    measure(app, process.pid, started)
                if reopening:
                    verify_restart(app, folder)
                else:
                    verify(app, folder, binary)
                    if args.restart:
                        set_newline(app, False)
                        size = app.js("new TextEncoder().encode(localStorage.getItem('lumen-workspace-v1')).length")
                        print(f"Saved workspace size: {size} bytes")
            except Exception:
                app.capture("desktop-failure")
                print("Test events", app.js("window.smoke"))
                raise
    finally:
        close_app(process)


def measure(app, pid, started):
    """Measure a single run. Includes CDP startup and a new WebView2 profile."""
    import psutil
    app.until("!!document.querySelector('.pane.active .xterm-helper-textarea')", timeout=30)
    surface = time.perf_counter() - started
    app.until("document.querySelector('.pane-title').innerText.includes('PowerShell ·')")
    prompt = time.perf_counter() - started
    print(f"Fresh profile: terminal UI {surface:.2f}s, PowerShell prompt {prompt:.2f}s")
    time.sleep(2)
    parent = psutil.Process(pid)

    def sample():
        cpu = {}
        for proc in [parent, *parent.children(recursive=True)]:
            try:
                times = proc.cpu_times()
                cpu[proc.pid] = times.user + times.system
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        return cpu

    initial = sample()
    start = time.perf_counter()
    time.sleep(5)
    final = sample()
    elapsed = time.perf_counter() - start
    work = sum(final[p] - initial[p] for p in final.keys() & initial.keys())
    print(f"Idle: {work:.3f} CPU seconds over {elapsed:.2f}s across "
          f"{len(initial.keys() & final.keys())} stable processes "
          f"({100 * work / elapsed / psutil.cpu_count():.3f}% of system CPU)")


if __name__ == "__main__":
    main()
