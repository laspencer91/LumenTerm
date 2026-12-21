"""Exercise portable and NSIS-marked builds in separate WebView profiles.
Pass the unmodified portable and the EXE extracted from the NSIS package.
The install and browser commands are intercepted before leaving the webview.
"""
import argparse
import json
from pathlib import Path
import tempfile
from agent_restore import window
from desktop_smoke import WORK, OBSERVE

VERSION = json.loads((WORK.parent / 'package.json').read_text(encoding='utf-8'))['version']

INTERCEPT = """
(() => {
  const fetch = window.fetch.bind(window)
  smoke.install = []
  smoke.checks = 0
  const reply = data => Promise.resolve(new Response(JSON.stringify(data), {
    headers:{'Tauri-Response':'ok','Content-Type':'application/json'}
  }))
  window.fetch = (url,opts) => {
    if (url === 'http://ipc.localhost/check_update') {
      smoke.checks++
      return reply('99.0.0')
    }
    if (url === 'http://ipc.localhost/install_update') {
      smoke.install.push(JSON.parse(opts.body))
      return reply(null)
    }
    return fetch(url,opts)
  }
})()
"""

def verify(binary, installed, live):
    with tempfile.TemporaryDirectory(dir=WORK, prefix="updater-", ignore_cleanup_errors=True) as tmp:
        with window(binary, Path(tmp)) as app:
            app.js(OBSERVE)
            if not live:
                app.js(INTERCEPT)
            app.key(",", "Comma", 188, 2)
            app.until(f"document.querySelector('.settings')?.innerText.includes('{VERSION}')")
            assert app.js("document.querySelector('.settings').innerText.toLowerCase().includes('portable')") != installed
            app.click('.settings [data-pref="check"]')
            if live:
                app.until("document.querySelector('.update-note')?.innerText.includes('up to date')", timeout=25)
                print("PASS  GitHub has the current release", binary)
                return
            app.until("!!document.querySelector('footer .offer')")
            assert app.js("smoke.checks === 1 && !smoke.install.length")
            app.click('.settings [data-pref="daily"]')
            app.until("document.querySelector('[data-pref=daily]').getAttribute('aria-checked')==='false'")
            app.key("Escape", "Escape", 27)
            app.click('footer .offer')
            app.until("document.querySelector('.upgrade')?.innerText.includes('99.0.0')")
            app.capture("installed-update" if installed else "portable-update")
            app.click('.upgrade .later')
            assert app.js("!smoke.install.length && !smoke.opens.length")
            app.click('footer .offer')
            if installed:
                app.until("document.querySelector('.upgrade .primary')?.innerText.includes('Update and restart')")
                app.click('.upgrade .primary')
                app.until("smoke.install.length === 1")
                assert app.js("smoke.install[0].version") == "99.0.0"
            else:
                app.click('.upgrade .primary')
                app.until("smoke.opens.length === 1")
                assert app.js("smoke.opens[0].target") == "https://github.com/laspencer91/LumenTerm/releases/latest"
                assert not app.js("smoke.install.length")
            print("PASS  Verified update choice for", binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("portable", type=Path)
    parser.add_argument("installed", type=Path)
    parser.add_argument("--live", action="store_true", help="Check GitHub after publishing this version")
    args = parser.parse_args()
    WORK.mkdir(exist_ok=True)
    verify(args.portable.resolve(strict=True), False, args.live)
    verify(args.installed.resolve(strict=True), True, args.live)
