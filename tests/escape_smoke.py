"""Check physical Escape through the real Windows PTY before and after Win32 input.

Run python tests/escape_smoke.py path/to/lumenterm.exe.
Requires the desktop_smoke.py dependencies and Windows' .NET Framework compiler.
"""

import argparse
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time

from desktop_smoke import Desktop, WORK, close_app, connect, page_url, wait_for


NATIVE = r"""
using System;
using System.IO;
using System.Runtime.InteropServices;
class Keys {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("kernel32.dll")] static extern bool SetConsoleMode(IntPtr handle, uint mode);
    static void Main() {
        IntPtr input = GetStdHandle(-10);
        uint saved;
        if (!GetConsoleMode(input, out saved) ||
            !SetConsoleMode(input, saved & ~(1u | 2u | 4u | 512u))) Environment.Exit(1);
        try {
            Console.Write("\x1b[?9001h");
            File.WriteAllText("native.ready", "on");
            while (true) {
                var key = Console.ReadKey(true);
                File.AppendAllText("native.keys", ((int)key.Key) + "," +
                    ((int)key.KeyChar) + "," + ((int)key.Modifiers) + "\n");
                if (key.Key == ConsoleKey.M) {
                    Console.Write("\x1b[?9001l");
                    File.WriteAllText("native.ready", "off");
                }
                if (key.Key == ConsoleKey.Q) break;
            }
        } finally {
            Console.Write("\x1b[?9001l");
            SetConsoleMode(input, saved);
            File.WriteAllText("native.done", "done");
        }
    }
}
"""


def verify(binary, folder):
    (folder / "keys.cs").write_text(NATIVE, encoding="ascii")
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    subprocess.run([str(compiler), "/nologo", "/out:keys.exe", "keys.cs"],
                   cwd=folder, check=True, timeout=25)
    (folder / "raw.cjs").write_text("""
const fs = require('node:fs');
const chunks = [];
process.stdin.setRawMode(true);
process.stdin.on('data', bytes => {
  chunks.push(bytes);
  if (chunks.length === 1) setTimeout(() => {
    fs.writeFileSync('raw.keys', Buffer.concat(chunks));
    process.exit();
  }, 150);
});
fs.writeFileSync('raw.ready', 'ready');
setTimeout(() => process.exit(1), 10000);
""", encoding="ascii")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, WEBVIEW2_USER_DATA_FOLDER=str(folder / "profile"),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                   f"--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}"))
    process = subprocess.Popen([str(binary)], cwd=binary.parent, env=env)
    try:
        url = wait_for("WebView2", lambda: page_url(process, port), timeout=30)
        with connect(url, proxy=None, max_size=20_000_000) as ws:
            app = Desktop(ws)
            app.until("!!document.querySelector('.pane.active .xterm-helper-textarea')", timeout=30)
            time.sleep(1.2)
            app.enter("Set-Location -LiteralPath '" + str(folder).replace("'", "''") + "'; .\\keys.exe")
            wait_for("native reader", (folder / "native.ready").exists)

            def native_key(key, code, vk, expected, modifiers=0):
                log = folder / "native.keys"
                before = len(log.read_text().splitlines()) if log.exists() else 0
                app.key(key, code, vk, modifiers)
                lines = wait_for(key + " console event", lambda:
                    log.read_text().splitlines() if log.exists() and
                    len(log.read_text().splitlines()) > before else None, timeout=4)
                assert lines[before:] == [expected], lines

            native_key("Escape", "Escape", 27, "27,27,0")
            native_key("Enter", "Enter", 13, "13,10,2", 8)  # Shift+Enter uses Win32 records.
            native_key("Escape", "Escape", 27, "27,27,0")
            native_key("m", "KeyM", 77, "77,109,0")
            wait_for("Win32 input disabled", lambda: (folder / "native.ready").read_text() == "off")
            time.sleep(.2)  # Let the terminal parse the mode transition.
            native_key("Escape", "Escape", 27, "27,27,0")
            native_key("q", "KeyQ", 81, "81,113,0")
            wait_for("native reader exit", (folder / "native.done").exists)

            app.enter("node .\\raw.cjs")
            wait_for("raw reader", (folder / "raw.ready").exists)
            app.key("Escape", "Escape", 27)
            log = folder / "raw.keys"
            wait_for("raw Escape byte", lambda: log.exists() and log.stat().st_size, timeout=4)
            assert log.read_bytes() == b"\x1b", log.read_bytes()
            print("PASS  Escape before/after Win32 keys, after disabling Win32 mode, and raw VT input")
    finally:
        close_app(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    binary = parser.parse_args().exe.resolve(strict=True)
    WORK.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=WORK, prefix="escape-", ignore_cleanup_errors=True) as tmp:
        verify(binary, Path(tmp))
