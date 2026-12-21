# Lumen Terminal guide

## Get Lumen for Windows x64

- **[Download the installer](https://github.com/laspencer91/LumenTerm/releases/latest/download/LumenTerm-Setup.exe)** and run it to install Lumen Terminal for your Windows account. Setup downloads the Microsoft Edge WebView2 Runtime if needed.
- **[Download the portable app](https://github.com/laspencer91/LumenTerm/releases/latest/download/LumenTerm.exe)** and open `LumenTerm.exe` directly if you already have WebView2.

Neither option requires Node.js, npm or Rust. The [release page](https://github.com/laspencer91/LumenTerm/releases/latest) includes SHA-256 checksums.

[Preview pinned below](workspace.png) · [Preview pinned on the right](workspace-side.png) · [Highlighted prompts with sample text](prompts.png)

## First launch

Lumen starts PowerShell in `D:\Development\Projects` when that directory exists. Otherwise it starts in your user profile. Use `cd` to choose a project before launching an agent.

## Updates

If you use v0.1.0, download the new installer or portable app once. Starting with v0.2.0, Lumen checks GitHub Releases in the background once a day. Open **Preferences** with **Ctrl + comma** to turn off **Check daily** or choose **Check for updates** at any time.

Click **Update available** in the status bar to see the version. **Later** leaves the update available. Background checks never restart Lumen.

- **Installed app** — Finish any running work and close other Lumen windows. Choose **Update and restart** to download and verify the signed installer. Restarting ends running shells and jobs. Lumen restores your workspace and can [resume saved conversations](#reopening-conversations).
- **Portable app** — Choose **View release** to open GitHub. Download the portable EXE and replace your copy after closing Lumen.

The updater checks the installer signature and the signed version. The initial downloads do not have a Windows publisher certificate.

## Rich agent replies

Choose **Agents → Codex** or **Agents → Claude Code**. Click an agent's name for a new tab or use the split buttons beside it to launch to the right or below. In a PowerShell pane, `Start-LumenCodex` and `Start-LumenClaude` start the integrated CLI in place. Both forward extra command-line arguments. Each installed CLI handles its own sign-in, permissions and folder trust.

Completed replies appear as Markdown in the workspace preview, with the source terminal in the header. Local pictures can appear inside the reply even when the agent links to them using a short label. You can scroll the reply separately or expand it to fill the workspace.

In Lumen PowerShell, bare `codex` and `claude` also use the integration. So do `codex resume <UUID>` and `claude --resume <UUID>` or `claude -r <UUID>`. Existing aliases and functions take precedence. Piped input, subcommands and other flags pass through to the installed CLI. Use the explicit launchers when you want integration with custom arguments.

**Highlight Codex prompts** in Preferences adds an accent and a subtle background to user messages, including the context line at the top of the grid. Codex supplies the text. Lumen recognizes the visible `›` prompt marker during integrated Codex sessions. Changing the setting does not edit terminal text, links or scrollback.

## Workspace preview

Each tab has one preview shared by all its terminals. Click the image icon beside Find or press **Ctrl + Shift + I** to show or hide it. The arrows step through up to 12 items. Closing a terminal leaves the tab's history intact. Closing the tab clears it.

- By default the preview floats over the right side so new content leaves the terminal grid at its current size. Use the **panel** button to move the preview to the bottom or back to the right.
- Use the **pin** button for a real split that keeps all terminals visible alongside the preview. Drag the divider to resize it or double-click to reset. Position, pinning and each edge's size are saved per tab.
- **Auto preview** can open a local image or a completed agent reply when the reader is empty or hidden. While you have something open, new output waits in history. Click the **new** count to read the next waiting item. The current preview keeps its place even when history fills.
- A repeated image path in terminal output stays quiet while its automatic preview is in history. If a tool overwrites that file, click its path or use Reload to see the updated version.
- Markdown and HTML file paths wait for a click, even behind labeled terminal links. Clicking a path or running `term preview` or `term image` switches the preview immediately. **Ctrl-click** opens a link externally.
- Scrolling through existing output never scans it for files. During native scrollback, detection of new image paths resumes at the live end. For applications that handle scrolling themselves, navigation can suppress automatic image detection until the next Enter. Click a path to preview it at any time.

## Try it locally

In Lumen's PowerShell, go to the cloned repository and run these lines individually.

```powershell
term inline .\docs\sunset.png
term preview .\docs\example.md
term image .\docs\sunset.png
```

- `term inline` sends a sized iTerm2 image to the terminal grid. It scrolls with the text. Use a small PNG or JPEG under 6 MiB and 8 megapixels. A terminal redraw or resize can erase grid images. Use Ctrl + Shift + I to recover the file from preview history.
- `term image` and `term preview` explicitly send a resolved file path to the workspace preview, even with Auto preview off. Use Reload after edits.
- **Ctrl-click** a URL, file or directory in the terminal or a rich reply to open it externally. Folders open in Explorer. Common documents, media and source files open in their default apps. Scripts, executables, shortcuts and unknown extensions are selected in Explorer to prevent accidental execution. Source line numbers are stripped before opening.
- The `term` function is local to the PowerShell session and leaves an existing command of the same name alone.

## Workspace

Select **Agents → Three panes** from a single pane to get a tall pane on the left and two stacked on the right. Drag a divider to adjust its position. Double-click a tab to rename it and clear the name to restore automatic titles. Single-pane tab titles follow the terminal title reported by the running program. Multi-pane tabs show the focused directory until renamed.

| Action | Keys |
| --- | --- |
| New tab | Ctrl + Shift + T |
| Shell and agent menu | Ctrl + Shift + P |
| Next or previous tab | Ctrl + Tab or Ctrl + Shift + Tab |
| Split right or down | Ctrl + Shift + D or E |
| Focus adjacent pane in layout order | Alt + arrow |
| Insert a newline in a multiline prompt | Shift + Enter |
| Maximize or restore pane | Ctrl + Shift + Enter |
| Close focused pane | Ctrl + Shift + W |
| Find in terminal | Ctrl + Shift + F |
| Toggle workspace preview | Ctrl + Shift + I |
| Copy selection or paste | Ctrl + Shift + C or V |
| Increase, decrease or reset font size | Ctrl + plus, minus or 0 |
| Preferences | Ctrl + comma |

**Shift+Enter inserts a newline** is on by default. Open **Preferences** with Ctrl + comma to change it for all tabs. Enter still submits and Shift + Enter in Find still goes to the previous match. In terminals, native Windows editors receive Shift + Enter when Win32 input mode is available. Programs reading raw bytes receive a line feed (Ctrl + J). The running program decides how to handle the key.

Switching tabs and resizing preserve processes. The local WebView2 profile saves the layout, names, last known directories, font size, preview and keyboard preferences.

## Reopening conversations

**Resume agent conversations** is on by default in Preferences. Close Lumen with a supported conversation still open. The next time you visit that tab, Lumen starts fresh shells in the saved directories and asks each CLI to resume its own conversation by ID. Closing Lumen ends the processes. Running tasks, terminal scrollback and preview contents do not survive the restart.

- Codex supplies a thread ID with its first completed turn. Claude Code supplies a session ID at startup or when a turn completes. Resuming by an explicit UUID works immediately. Sessions started in older Lumen builds have no stored ID.
- Exiting an agent back to its shell clears that pane's resume entry. Closing a pane or tab removes it from the saved workspace. Turn off **Resume agent conversations** to save only the shell layout.
- Lumen stores the agent name and UUID with the workspace. The CLI manages its own conversation history. Lumen never replays the original prompt, launch flags or permission settings. If the original directory is unavailable, Lumen opens a shell and skips resume. The CLI handles missing histories, sign-in and trust prompts.

## Boundaries

- The Codex integration sets a per-invocation [notify command](https://learn.chatgpt.com/docs/config-file/config-advanced). It takes the place of any other notify command for this launch. Windows limits command-line length, so very long notifications can be missed. The Claude launcher supplies invocation-specific [SessionStart and Stop hooks](https://code.claude.com/docs/en/hooks). No global agent configuration or PowerShell profile is edited.
- Codex can [send completion notifications for automatic session titles](https://github.com/openai/codex/issues/43384). Lumen checks the title request and response together, then discards that background event before it reaches preview history or changes the saved conversation. This check depends on the wording Codex uses for title requests.
- A local named pipe carries start and exit events, conversation IDs, final reply text and directory, or an explicit preview path. Agent text and terminal output are treated as untrusted. Replies do not execute commands. Images require a supported local raster file or terminal image protocol. Remote links do not fetch images automatically.
- Static HTML and Markdown use a sanitized reader with themed typography. Page scripts, embedded frames, forms, custom CSS and network content are excluded. Ctrl-click the original HTML file to use the browser.
- Previews accept PNG, JPEG, GIF, WebP and BMP up to 24 MiB and 32 megapixels, and UTF-8 Markdown or HTML up to 1 MiB. Network shares, mapped drives, junctions, symlinks and cloud placeholders are excluded. PowerShell and Command Prompt report directories. WSL path resolution is limited to accessible Windows mounts and depends on shell directory reporting.
- The workspace preview stays outside the CLI's cursor grid during redraws. Native terminal image traffic uses the grid. Image detection uses newly completed lines and OSC 8 hyperlinks. For ambiguous or heavily wrapped paths, print the full path on its own line or use the integrated agent launcher.

## Build on Windows

These steps are only for developers building from source. Use a Windows Rust MSVC toolchain, Visual Studio C++ build tools, WebView2 and Node 24. Run from the repository root.

```powershell
npm ci
npm run release
.\LumenTerm.exe
```

The release script embeds the frontend in the executable and copies it to the project root. Close the root copy before replacing it.

To package the release executable as a per-user installer, run the following from the same directory. The installer appears under `src-tauri/target/release/bundle/nsis/`.

```powershell
npm run installer
```

The NSIS bundler marks the installed executable. Keep the portable copy from `npm run release` separate. To publish a stable release, update the npm, Cargo and Tauri versions and lockfiles together, then push a matching `vX.Y.Z` tag on a commit from `main`. The [Windows workflow](../.github/workflows/release.yml) builds both packages and signs the installer using the repository secret `TAURI_SIGNING_PRIVATE_KEY`. It verifies the assets before publishing the binaries, checksums, signature and `latest.json`. Forks should set their own release URLs, workflow repository and updater key pair.

## Tests

Run these commands from the repository root after building.

```powershell
npm test
cargo test --release --manifest-path src-tauri/Cargo.toml -- --include-ignored
cargo clippy --release --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
python tests/desktop_smoke.py LumenTerm.exe --restart
python tests/agent_restore.py LumenTerm.exe
```

The optional Rust launcher test requires both CLIs. The desktop harness requires Python 3.10+, Pillow and websockets 15+. It uses an isolated WebView2 profile, drives the native app, injects representative replies locally and intercepts the last outbound default-app call. Screenshots land in `.work`.

Run `python tests/update_smoke.py LumenTerm.exe path/to/extracted/lumenterm.exe` with the EXE extracted from the NSIS installer. It simulates a newer release and intercepts installation and external navigation. After publishing, append `--live` to verify the GitHub version check from both packages.

The `--restart` check reopens the test profile and verifies that tabs, directories, split panes and the newline preference survive. It also checks that the shells are fresh and inactive tabs start on demand. The agent restore test uses temporary local CLI stand-ins compiled with the Windows .NET Framework compiler. For a single-run startup and idle CPU sample, install psutil in the test environment and append `--measure` to the desktop smoke command. It measures through the debugging connection with a fresh WebView2 profile. Results include instrumentation overhead.
