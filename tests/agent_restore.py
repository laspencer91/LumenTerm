"""Isolated Windows integration test. Run python tests/agent_restore.py path/to/lumenterm.exe.

Requires the desktop_smoke.py dependencies and Windows' .NET Framework compiler.
Only temporary, inert executables named codex and claude are visible to the shells.
"""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from uuid import uuid4

from desktop_smoke import Desktop, WORK, close_app, connect, page_url, wait_for


# portable-pty merges the registry PATH into each new process. Lumen itself
# selects pwsh.exe from its own PATH before that merge. Use a private launcher
# to pass the real integration script to profile-free Windows PowerShell, reset
# PATH inside it and check both agent resolutions before allowing any command.
FIXTURE = r"""
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
class Fixture {
  static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string name = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
    string pane = Guid.Parse(Environment.GetEnvironmentVariable("LUMEN_SESSION_ID")).ToString();
    if (name == "pwsh") {
      if (args.Length != 4 || args[2] != "-Command") return 10;
      string init = @"
        $ErrorActionPreference = 'Stop'
        Set-Location -LiteralPath $env:LUMEN_TEST
        Set-PSReadLineOption -HistorySaveStyle SaveNothing
        foreach ($name in 'codex','claude') {
          $path = Join-Path $env:LUMEN_TEST ($name + '.exe')
          if ((Get-Command $name).Path -ne $path) { exit 11 }
        }
        [IO.File]::WriteAllText((Join-Path $env:LUMEN_TEST ($env:LUMEN_SESSION_ID + '.ready')), 'ok')
        $ErrorActionPreference = 'Continue'
      " + args[3];
      string ps = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
      var start = new ProcessStartInfo(ps, "-NoLogo -NoProfile -NoExit -EncodedCommand " +
        Convert.ToBase64String(Encoding.Unicode.GetBytes(init)));
      start.UseShellExecute = false;
      start.EnvironmentVariables["PATH"] = dir;
      start.EnvironmentVariables["LUMEN_TEST"] = dir;
      using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
    }
    if (name != "codex" && name != "claude") return 12;
    string log = Path.Combine(dir, pane + "." + name + ".args");
    File.WriteAllLines(log, args);
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.Title = "Campaign review";
    Console.Clear();
    Console.WriteLine("\u203a Review the campaign simulation");
    Console.WriteLine();
    Console.WriteLine("\u2022 All three scenarios passed.");
    Console.WriteLine();
    Console.WriteLine("\u203a Show the test results");
    Console.WriteLine();
    Console.WriteLine("\u2022 Winter Road     Passed    3.0s");
    Console.WriteLine("  Two Fires       Passed    4.1s");
    Console.WriteLine("  Hearthkeep      Passed    2.2s");
    Console.WriteLine();
    Console.WriteLine(new string('\u2500', 75));
    Console.Write("\u203a ");
    for (int i=0; i<1200; i++) {
      if (File.Exists(log + ".exit")) return 0;
      Thread.Sleep(100);
    }
    return 13;
  }
}
"""

STATE = "JSON.parse(localStorage.getItem('lumen-workspace-v1'))"
BANDS = "document.querySelectorAll('.pane.active .xterm-screen .lumen-prompt-band').length"
PRIVATE = "never-save-test-" + uuid4().hex


def fixtures(folder):
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    source = folder / "fixture.cs"
    source.write_text(FIXTURE, encoding="ascii")
    subprocess.run([str(compiler), "/nologo", "/target:exe", "/out:pwsh.exe", source.name],
                   cwd=folder, check=True, timeout=25)
    for agent in ("codex", "claude"):
        shutil.copyfile(folder / "pwsh.exe", folder / f"{agent}.exe")


@contextmanager
def window(binary, folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, PATH=str(folder), TEMP=str(folder), TMP=str(folder),
               CODEX_HOME=str(folder / "codex"), CLAUDE_CONFIG_DIR=str(folder / "claude"),
               WEBVIEW2_USER_DATA_FOLDER=str(folder / "profile"),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                   f"--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}"))
    process = subprocess.Popen([str(binary)], cwd=folder, env=env)
    try:
        url = wait_for("WebView2", lambda: page_url(process, port), timeout=30)
        with connect(url, proxy=None, max_size=20_000_000) as ws:
            app = Desktop(ws)
            app.until("!!document.querySelector('.pane.active .xterm-helper-textarea')", timeout=30)
            try:
                yield app
            except Exception:
                app.capture("restore-failure")
                raise
    finally:
        close_app(process)


def active(app, folder):
    pane = app.js("document.querySelector('.pane.active').dataset.id")
    wait_for("isolated shell for " + pane, (folder / f"{pane}.ready").exists)
    return pane


def preference(app, name, enabled):
    app.key(",", "Comma", 188, 2)
    selector = f".settings button[data-pref={name}]"
    checked = f"document.querySelector('{selector}')?.getAttribute('aria-checked')"
    if app.until(checked) != str(enabled).lower():
        app.click(selector)
        app.until(checked + " === " + json.dumps(str(enabled).lower()))
    app.key("Escape", "Escape", 27)


def seed(app, folder, binary, agent, prompt_test=False):
    pane = active(app, folder)
    uid = str(uuid4())
    print_prompt = ("[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Clear-Host; "
                    "[Console]::WriteLine(([string][char]0x203a + ' Review the campaign simulation')); "
                    "[Console]::WriteLine(''); [Console]::WriteLine(([string][char]0x2022 + ' All three scenarios passed.')); "
                    "[Console]::WriteLine(''); [Console]::WriteLine(([string][char]0x203a + ' Show the test results'))")
    if prompt_test:
        app.enter(print_prompt)
        time.sleep(.4)
        assert app.js(BANDS) == 0, "Painted a plain PowerShell line"
    # Use the normal interactive command. Its pane-local wrapper must send
    # the start event, and the process must still be live when Lumen closes.
    app.enter(agent)
    log = folder / f"{pane}.{agent}.args"
    wait_for("integrated " + agent, lambda: log.exists() and log.stat().st_size)
    args = log.read_text(encoding="utf-8-sig").splitlines()
    assert args[0] == ("-c" if agent == "codex" else "--settings"), args
    log.rename(log.with_suffix(".initial"))
    expr = f"{STATE}?.sessions['{pane}']?.conversation"
    if agent == "codex":
        app.until(BANDS + " >= 2")
        if prompt_test:
            app.until("!!document.querySelector('.pane.active .lumen-prompt-band.context')")
            time.sleep(.2)
            app.capture("restore-prompts")
            preference(app, "prompts", False)
            app.until(BANDS + " === 0")
            preference(app, "prompts", True)
            app.until(BANDS + " >= 2")
            title = {"type": "agent-turn-complete", "thread-id": str(uuid4()),
                     "input-messages": ["Generate a concise, single-line task title of at most "
                                        "36 characters. Do not answer the request.\n\nUser prompt:\n" + PRIVATE],
                     "last-assistant-message": '{"title":"Review test results"}'}
            # Codex can finish the temporary title thread before or after the real turn.
            subprocess.run([str(binary), "--reply", pane, json.dumps(title)], timeout=8, check=True)
            time.sleep(.3)
            opened = app.js("!!document.querySelector('.preview-host')")
            stored = app.js(f"!!{expr}")
            assert not (opened or stored), f"Title opened preview={opened}, saved temporary ID={stored}"
        payload = {"type": "agent-turn-complete", "thread-id": uid,
                   "input-messages": [PRIVATE], "last-assistant-message": PRIVATE}
        subprocess.run([str(binary), "--reply", pane, json.dumps(payload)], timeout=8, check=True)
        if prompt_test:
            app.until(f"document.querySelector('.preview-doc')?.textContent.includes('{PRIVATE}')")
            subprocess.run([str(binary), "--reply", pane, json.dumps(title)], timeout=8, check=True)
            time.sleep(.3)
            assert not app.js("!!document.querySelector('.preview-host small')"), "Queued title in history"
    else:
        time.sleep(.4)
        assert app.js(BANDS) == 0, "Painted a Claude line as Codex"
        start = {"hook_event_name": "SessionStart", "session_id": uid}
        subprocess.run([str(binary), "--claude-session", pane], input=json.dumps(start).encode(), timeout=8, check=True)
        app.until(f"{STATE}?.sessions['{pane}']?.conversation?.id === '{uid}'")
        payload = {"hook_event_name": "Stop", "session_id": uid, "last_assistant_message": PRIVATE}
        subprocess.run([str(binary), "--reply", pane], input=json.dumps(payload).encode(), timeout=8, check=True)
    app.until(f"{expr}?.id === '{uid}'")
    assert app.js(expr) == {"agent": agent, "id": uid}
    assert PRIVATE not in app.js("JSON.stringify(localStorage)")
    if prompt_test:
        preference(app, "resume", False)
        app.until(f"!{expr}")
        preference(app, "resume", True)
        app.until(f"{expr}?.id === '{uid}'")
    return agent, uid


def resumed(app, folder, expected):
    panes = app.js("""[...document.querySelectorAll('.pane')].filter(p=>p.offsetWidth)
        .sort((a,b)=>a.offsetLeft-b.offsetLeft).map(p=>p.dataset.id)""")
    assert len(panes) == len(expected)
    for pane, (agent, uid) in zip(panes, expected):
        log = folder / f"{pane}.{agent}.args"
        wait_for("resume in " + pane, lambda: log.exists() and log.stat().st_size)
        args = log.read_text(encoding="utf-8-sig").splitlines()
        verb = "resume" if agent == "codex" else "--resume"
        assert args[-2:] == [verb, uid], (pane, agent, args)
        assert PRIVATE not in str(args)
        # Let the stub exit normally. The actual launcher's finally block
        # must clear its resume metadata without closing the terminal pane.
        session = f"{STATE}?.sessions['{pane}']"
        app.until(f"{session}?.conversation?.id === '{uid}'")
        Path(str(log) + ".exit").touch()
        app.until(f"{session} && !{session}.conversation")
    assert PRIVATE not in app.js("JSON.stringify(localStorage)")


def verify(binary, folder):
    fixtures(folder)
    with window(binary, folder) as app:
        active(app, folder)
        preference(app, "resume", True)
        preference(app, "prompts", True)
        left = seed(app, folder, binary, "codex", prompt_test=True)
        app.shortcut("D")
        app.until("document.querySelectorAll('.pane').length === 2")
        right = seed(app, folder, binary, "claude")
        app.shortcut("T")
        app.until("document.querySelectorAll('.tab').length === 2")
        other = seed(app, folder, binary, "codex")
        app.key("Tab", "Tab", 9, 2)
        app.until(f"{STATE}.active === {STATE}.tabs[0].id")
        assert not list(folder.glob("*.args"))
    with window(binary, folder) as app:
        app.until("document.querySelectorAll('.pane').length === 2")
        resumed(app, folder, [left, right])
        assert len(list(folder.glob("*.args"))) == 2, "Restored an unvisited tab"
        app.key("Tab", "Tab", 9, 2)
        app.until("document.querySelectorAll('.pane').length === 3")
        resumed(app, folder, [other])
    with window(binary, folder) as app:
        active(app, folder)
        app.key("Tab", "Tab", 9, 2)
        app.until("document.querySelectorAll('.pane').length === 3")
        app.until("""[...document.querySelectorAll('.pane-title')].every(t =>
            t.innerText.includes('PowerShell'))""")
        assert len(list(folder.glob("*.args"))) == 3, "Replayed an explicitly exited agent"
    print("PASS  Codex prompt bands, hidden title isolation, exact per-pane UUID resume, lazy tabs, private storage, agent exit")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    exe = parser.parse_args().exe.resolve(strict=True)
    WORK.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=WORK, prefix="restore-", ignore_cleanup_errors=True) as tmp:
        verify(exe, Path(tmp))
