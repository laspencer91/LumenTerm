//! One ConPTY per shell. Its input, output and child wait each have a separate
//! worker. Windows console pipe operations and ClosePseudoConsole can block.
use anyhow::{bail, ensure, Context, Result};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, PtySize};
use std::{
    collections::HashMap,
    env,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread,
};
use tauri::{
    ipc::{Channel, Response},
    State,
};

const CHUNK: usize = 32 * 1024;
const OUTPUT_WINDOW: usize = 512 * 1024;
const INPUT_WINDOW: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub struct Sessions(Arc<Registry>);

#[derive(Default)]
struct Registry {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

enum Input {
    Data(String),
    Resize(PtySize),
}

#[derive(Default)]
struct Flow {
    stopped: bool,
    unacked: usize,
    queued: usize,
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
}

struct Session {
    input: mpsc::SyncSender<Input>,
    flow: Mutex<Flow>,
    ready: Condvar,
}

impl Session {
    fn enqueue(&self, event: Input) -> Result<(), String> {
        let size = match &event {
            Input::Data(data) => data.len(),
            Input::Resize(_) => 0,
        };
        let mut flow = self.flow.lock().unwrap();
        if flow.stopped {
            return Err("Shell closed".into());
        }
        if flow.queued + size > INPUT_WINDOW {
            return Err("Paste is too large for the input queue".into());
        }
        self.input
            .try_send(event)
            .map_err(|_| "Shell input unavailable")?;
        flow.queued += size;
        Ok(())
    }

    fn ack(&self, bytes: usize) {
        let mut flow = self.flow.lock().unwrap();
        flow.unacked = flow.unacked.saturating_sub(bytes);
        self.ready.notify_one();
    }

    fn stop(&self) {
        let killer = {
            let mut flow = self.flow.lock().unwrap();
            flow.stopped = true;
            self.ready.notify_all();
            flow.killer.take()
        };
        if let Some(mut killer) = killer {
            let _ = killer.kill();
        }
    }

    fn pump(&self, mut reader: impl Read, output: &Channel<Response>) {
        let mut buf = [0; CHUNK];
        loop {
            let count = match reader.read(&mut buf) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) | Ok(0) => break,
                Ok(count) => count,
            };
            let mut flow = self
                .ready
                .wait_while(self.flow.lock().unwrap(), |f| {
                    !f.stopped && f.unacked + count > OUTPUT_WINDOW
                })
                .unwrap();
            // Even after cancellation, keep draining Windows' final frame so
            // the wait thread can finish closing the pseudoconsole.
            if flow.stopped {
                continue;
            }
            flow.unacked += count;
            drop(flow);
            if output.send(Response::new(buf[..count].to_vec())).is_err() {
                self.stop();
            }
        }
    }
}

fn dimensions(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 1000),
        rows: rows.clamp(1, 500),
        ..Default::default()
    }
}

#[derive(serde::Deserialize)]
pub struct ShellLaunch {
    shell: String,
    resume: Option<Conversation>,
}

#[derive(serde::Deserialize)]
#[serde(tag = "agent", rename_all = "lowercase", deny_unknown_fields)]
enum Conversation {
    Codex { id: String },
    Claude { id: String },
}

impl Conversation {
    fn command(&self) -> Result<String> {
        // Never replay command history, agent text, user options or a path.
        // The only variable in these fixed invocations is a canonical UUID.
        let (launcher, id) = match self {
            Self::Codex { id } => ("Start-LumenCodex resume", id),
            Self::Claude { id } => ("Start-LumenClaude --resume", id),
        };
        ensure!(crate::agents::valid_uuid(id), "Invalid conversation ID");
        Ok(format!("{launcher} '{id}'"))
    }
}

fn shell_command(launch: &ShellLaunch, id: &str, cwd: &Path) -> Result<CommandBuilder> {
    let system32 =
        PathBuf::from(env::var_os("SystemRoot").context("Missing SystemRoot")?).join("System32");
    let mut command = match launch.shell.as_str() {
        "powershell" => {
            let program = env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join("pwsh.exe"))
                .find(|exe| exe.is_file())
                .unwrap_or_else(|| system32.join(r"WindowsPowerShell\v1.0\powershell.exe"));
            let mut cmd = CommandBuilder::new(program);
            let mut init =
                concat!(include_str!("prompt.ps1"), "\n", include_str!("agents.ps1")).to_owned();
            if let Some(conversation) = &launch.resume {
                init.push('\n');
                init.push_str(&conversation.command()?);
            }
            cmd.args(["-NoLogo", "-NoExit", "-Command", &init]);
            cmd
        }
        "cmd" => {
            let mut cmd = CommandBuilder::new(system32.join("cmd.exe"));
            let prompt = env::var("PROMPT").unwrap_or_else(|_| "$P$G".to_owned());
            cmd.env("PROMPT", format!(r"$E]9;9;$P$E\{prompt}"));
            cmd
        }
        "wsl" => CommandBuilder::new(system32.join("wsl.exe")),
        _ => bail!("Unknown shell profile"),
    };
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "LumenTerm");
    // A desktop window started by a noninteractive Codex command inherits
    // that command's color suppression. The new PTY is interactive.
    if env::var("TERM").as_deref() == Ok("dumb")
        && env::var("CODEX_CI").as_deref() == Ok("1")
        && env::var("NO_COLOR").as_deref() == Ok("1")
    {
        command.env_remove("NO_COLOR");
    }
    command.env("LUMEN_SESSION_ID", id);
    command.env("LUMEN_EXE", env::current_exe()?);
    Ok(command)
}

fn initial_directory(cwd: Option<String>) -> Result<PathBuf> {
    // Restored directories may come from untrusted OSC output. Reject UNC,
    // mapped drives and reparse points before following the path.
    [
        cwd.map(|p| PathBuf::from(p.replace('/', "\\"))),
        Some(PathBuf::from(r"D:\Development\Projects")),
        env::var_os("USERPROFILE").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .find(|dir| crate::resources::local_directory(dir))
    .context("No usable starting directory")
}

impl Sessions {
    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        self.0
            .sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Shell closed".into())
    }

    fn close(&self, id: &str) {
        let session = self.0.sessions.lock().unwrap().remove(id);
        if let Some(session) = session {
            session.stop();
        }
    }

    pub fn close_all(&self) {
        self.0.close_all();
    }
}

impl Registry {
    fn remove(&self, id: &str, session: &Arc<Session>) {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, session))
        {
            sessions.remove(id);
        }
    }

    fn close_all(&self) {
        let sessions = std::mem::take(&mut *self.sessions.lock().unwrap());
        for session in sessions.into_values() {
            session.stop();
        }
    }

    fn start(
        self: &Arc<Self>,
        id: String,
        cwd: Option<String>,
        mut launch: ShellLaunch,
        size: PtySize,
        output: Channel<Response>,
    ) -> Result<String> {
        ensure!(
            !id.is_empty() && id.len() <= 128 && !id.contains('\0'),
            "Invalid session ID"
        );
        let directory = initial_directory(cwd.clone())?;
        if cwd.as_deref().map(Path::new) != Some(directory.as_path()) {
            // A missing project may fall back to the default shell directory.
            // Never resume an agent in that fallback project.
            launch.resume = None;
        }
        let cwd = directory;
        let command = shell_command(&launch, &id, &cwd)?;
        let (input, events) = mpsc::sync_channel(1024);
        let session = Arc::new(Session {
            input,
            flow: Mutex::default(),
            ready: Condvar::new(),
        });

        // Reserve before spawning, without holding a cross-session lock over
        // any pipe operations. close_session can also cancel a pending start.
        {
            let mut sessions = self.sessions.lock().unwrap();
            ensure!(!sessions.contains_key(&id), "Duplicate session ID");
            sessions.insert(id.clone(), session.clone());
        }
        let launch = || -> Result<_> {
            let pair = native_pty_system().openpty(size)?;
            let reader = pair.master.try_clone_reader()?;
            let writer = pair.master.take_writer()?;
            let child = pair.slave.spawn_command(command)?;
            Ok((pair.master, reader, writer, child))
        };
        let (master, reader, mut writer, mut child) =
            launch().inspect_err(|_| self.remove(&id, &session))?;
        {
            let mut flow = session.flow.lock().unwrap();
            if flow.stopped {
                let _ = child.kill();
            } else {
                flow.killer = Some(child.clone_killer());
            }
        }
        let master = Arc::new(Mutex::new(master));
        let resize = Arc::downgrade(&master);
        let weak = Arc::downgrade(&session);

        thread::spawn(move || {
            while let Ok(event) = events.recv() {
                let Some(session) = weak.upgrade() else { break };
                if session.flow.lock().unwrap().stopped {
                    break;
                }
                match event {
                    Input::Data(data) => {
                        if writer.write_all(data.as_bytes()).is_err() {
                            session.stop();
                            break;
                        }
                        session.flow.lock().unwrap().queued -= data.len();
                    }
                    Input::Resize(size) => {
                        let Some(master) = resize.upgrade() else {
                            break;
                        };
                        let _ = master.lock().unwrap().resize(size);
                    }
                }
            }
        });
        thread::spawn(move || {
            let _ = child.wait();
            // Do not keep the master alive in either pipe thread. Dropping it
            // here initiates the EOF which wakes a blocked reader.
            drop(master);
        });

        let registry = Arc::downgrade(self);
        thread::spawn(move || {
            session.pump(reader, &output);
            session.stop();
            if let Some(registry) = registry.upgrade() {
                registry.remove(&id, &session);
            }
            let _ = output.send(Response::new(Vec::<u8>::new()));
        });
        Ok(cwd.to_string_lossy().into_owned())
    }
}

impl Drop for Registry {
    fn drop(&mut self) {
        self.close_all();
    }
}

#[tauri::command]
pub async fn start_session(
    id: String,
    cwd: Option<String>,
    launch: ShellLaunch,
    cols: u16,
    rows: u16,
    output: Channel<Response>,
    state: State<'_, Sessions>,
) -> Result<String, String> {
    let manager = Arc::clone(&state.inner().0);
    tauri::async_runtime::spawn_blocking(move || {
        let result = manager.start(id, cwd, launch, dimensions(cols, rows), output);
        result.map_err(|e| format!("Unable to start shell. {e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn write_session(id: String, data: String, state: State<'_, Sessions>) -> Result<(), String> {
    state.get(&id)?.enqueue(Input::Data(data))
}

#[tauri::command]
pub fn resize_session(
    id: String,
    cols: u16,
    rows: u16,
    state: State<'_, Sessions>,
) -> Result<(), String> {
    state
        .get(&id)?
        .enqueue(Input::Resize(dimensions(cols, rows)))
}

#[tauri::command]
pub fn ack_session(id: String, bytes: usize, state: State<'_, Sessions>) -> Result<(), String> {
    // The last batch may be acknowledged after the process has exited.
    if let Ok(session) = state.get(&id) {
        session.ack(bytes);
    }
    Ok(())
}

#[tauri::command]
pub fn close_session(id: String, state: State<'_, Sessions>) -> Result<(), String> {
    state.close(&id);
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use tauri::ipc::InvokeResponseBody;

    impl From<&str> for ShellLaunch {
        fn from(shell: &str) -> Self {
            Self {
                shell: shell.into(),
                resume: None,
            }
        }
    }

    #[test]
    fn resumes_only_known_agents_by_exact_uuid() {
        let id = "a602ca4b-8efd-4d1c-940a-54822913c84c".to_owned();
        let codex = Conversation::Codex { id: id.clone() };
        let claude = Conversation::Claude { id: id.clone() };
        assert_eq!(
            codex.command().unwrap(),
            format!("Start-LumenCodex resume '{id}'")
        );
        assert_eq!(
            claude.command().unwrap(),
            format!("Start-LumenClaude --resume '{id}'")
        );
        for invalid in ["", "--last", "hello';exit", "latest", "a\nb"] {
            assert!(Conversation::Codex { id: invalid.into() }
                .command()
                .is_err());
        }
        for bad in [
            serde_json::json!({"agent":"cmd","id":id}),
            serde_json::json!({"agent":"claude","id":id,"prompt":"ignored"}),
        ] {
            assert!(serde_json::from_value::<Conversation>(bad).is_err());
        }
    }

    fn capture() -> (Channel<Response>, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |message| {
            let InvokeResponseBody::Raw(data) = message else {
                panic!("Expected binary PTY data")
            };
            let _ = tx.send(data);
            Ok(())
        });
        (channel, rx)
    }

    fn read_until(session: &Session, rx: &mpsc::Receiver<Vec<u8>>, pattern: &str) {
        let mut raw = Vec::new();
        let timeout = Instant::now() + Duration::from_secs(15);
        loop {
            let bytes = rx
                .recv_timeout(timeout.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|e| {
                    panic!(
                        "{e} waiting for {pattern:?}. Received {:?}",
                        String::from_utf8_lossy(&raw)
                    )
                });
            assert!(!bytes.is_empty(), "Shell exited before sending {pattern:?}");
            session.ack(bytes.len());
            let before = raw.len();
            raw.extend(bytes);
            // Respond to ConPTY's cursor-inheritance query like xterm.js.
            if raw[before.saturating_sub(3)..]
                .windows(4)
                .any(|seq| seq == b"\x1b[6n")
            {
                session.enqueue(Input::Data("\x1b[1;1R".into())).unwrap();
            }
            if String::from_utf8_lossy(&raw).contains(pattern) {
                return;
            }
        }
    }

    fn await_exit(rx: &mpsc::Receiver<Vec<u8>>) {
        let timeout = Instant::now() + Duration::from_secs(10);
        while !rx
            .recv_timeout(timeout.saturating_duration_since(Instant::now()))
            .unwrap()
            .is_empty()
        {}
    }

    #[test]
    fn powershell_prompt_input_resize_directory_preview_and_exit() {
        let sessions = Sessions::default();
        let (channel, rx) = capture();
        let id = "test-powershell";
        let cwd = env!("CARGO_MANIFEST_DIR");
        let actual = sessions
            .0
            .start(
                id.into(),
                Some(cwd.into()),
                "powershell".into(),
                dimensions(120, 24),
                channel,
            )
            .unwrap();
        assert_eq!(actual, cwd);
        let session = sessions.get(id).unwrap();
        read_until(&session, &rx, &format!("\x1b]9;9;{cwd}"));
        session.enqueue(Input::Resize(dimensions(130, 30))).unwrap();
        session.enqueue(Input::Data("'session=' + $env:LUMEN_SESSION_ID + ' width=' + $Host.UI.RawUI.WindowSize.Width\r".into())).unwrap();
        read_until(&session, &rx, "session=test-powershell width=130");
        session
            .enqueue(Input::Data("Show-Lumen .\\Cargo.toml\r".into()))
            .unwrap();
        read_until(&session, &rx, &format!("{cwd}\\Cargo.toml"));
        session
            .enqueue(Input::Data("Set-Location src\r".into()))
            .unwrap();
        read_until(&session, &rx, &format!("\x1b]9;9;{cwd}\\src"));
        session.enqueue(Input::Data("exit\r".into())).unwrap();
        await_exit(&rx);
        assert!(sessions.get(id).is_err());
    }

    #[test]
    fn close_session_releases_running_shell() {
        let sessions = Sessions::default();
        let (channel, rx) = capture();
        sessions
            .0
            .start(
                "one".into(),
                None,
                "cmd".into(),
                dimensions(120, 24),
                channel,
            )
            .unwrap();
        let session = sessions.get("one").unwrap();
        read_until(&session, &rx, ">");
        session
            .enqueue(Input::Data("echo CHECK-%LUMEN_SESSION_ID%\r".into()))
            .unwrap();
        read_until(&session, &rx, "CHECK-one");
        sessions.close("one");
        await_exit(&rx);
        assert!(sessions.get("one").is_err());
    }

    #[test]
    fn closing_a_new_tab_does_not_require_an_attached_renderer() {
        let sessions = Sessions::default();
        let (channel, rx) = capture();
        sessions
            .0
            .start(
                "transient".into(),
                None,
                "cmd".into(),
                dimensions(80, 24),
                channel,
            )
            .unwrap();
        sessions.close_all();
        await_exit(&rx);
    }

    #[test]
    #[ignore = "Requires both Codex and Claude Code installed on PATH"]
    fn installed_agent_launchers() {
        let sessions = Sessions::default();
        let id = "a602ca4b-8efd-4d1c-940a-54822913c84c";
        let (channel, rx) = capture();
        sessions
            .0
            .start(
                id.into(),
                None,
                "powershell".into(),
                dimensions(130, 24),
                channel,
            )
            .unwrap();
        let session = sessions.get(id).unwrap();
        read_until(&session, &rx, "\x1b]9;9;");
        session
            .enqueue(Input::Data("Start-LumenCodex --version\r".into()))
            .unwrap();
        read_until(&session, &rx, "codex-cli ");
        session
            .enqueue(Input::Data("Start-LumenClaude --version\r".into()))
            .unwrap();
        read_until(&session, &rx, "Claude Code");
        session.enqueue(Input::Data("exit\r".into())).unwrap();
        await_exit(&rx);
    }

    #[test]
    fn output_ack_resumes_reader_and_close_releases_backpressure() {
        let (input, _) = mpsc::sync_channel(1);
        let session = Arc::new(Session {
            input,
            flow: Mutex::default(),
            ready: Condvar::new(),
        });
        let (channel, rx) = capture();
        let reader = session.clone();
        let worker = thread::spawn(move || {
            reader.pump(io::repeat(7).take((OUTPUT_WINDOW * 2) as u64), &channel);
        });
        for _ in 0..OUTPUT_WINDOW / CHUNK {
            assert_eq!(
                rx.recv_timeout(Duration::from_secs(2)).unwrap().len(),
                CHUNK
            );
        }
        assert_eq!(session.flow.lock().unwrap().unacked, OUTPUT_WINDOW);
        session.ack(CHUNK);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).unwrap().len(),
            CHUNK
        );
        session.stop();
        worker.join().unwrap();
        assert!(rx.try_recv().is_err());
    }
}
