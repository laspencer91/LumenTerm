//! Agent lifecycle, final answers and previews share a local pipe per pane.
//! Do not persist full hook payloads: they also include the user's prompt.
//! A reply is untrusted display data, never a command or an approval.

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env,
    io::{self, IsTerminal, Read},
    path::Path,
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    task::JoinHandle,
    time::timeout,
};
use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;

const LIMIT: usize = 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(2);

// Deserialize only the fields used here. Unknown hook fields can contain
// prompts, transcripts, commands and tool inputs that must stay out of IPC.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Hook {
    #[serde(alias = "last-assistant-message", alias = "last_assistant_message")]
    message: Option<String>,
    cwd: String,
    #[serde(rename = "thread-id")]
    thread_id: serde_json::Value,
    #[serde(rename = "input-messages")]
    input_messages: serde_json::Value,
    session_id: serde_json::Value,
    hook_event_name: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

// Codex's temporary title thread inherits notify, including its own thread ID
// (openai/codex#43384). The legacy event has no source field. Match the TUI's
// request template as well as the result so user-requested JSON still works.
fn is_codex_title(hook: &Hook) -> bool {
    if hook.kind.as_deref() != Some("agent-turn-complete") || hook.hook_event_name.is_some() {
        return false;
    }
    let Some(prompt) = hook.input_messages.get(0).and_then(|v| v.as_str()) else {
        return false;
    };
    if !prompt.starts_with("Generate a concise, single-line task title")
        || !prompt
            .lines()
            .any(|line| matches!(line, "User prompt:" | "Recent conversation messages:"))
    {
        return false;
    }
    let message = hook.message.as_deref().unwrap_or_default().trim();
    // An empty auxiliary turn must not supply a resume ID either.
    message.is_empty()
        || serde_json::from_str::<serde_json::Value>(message).is_ok_and(|value| {
            value.as_object().is_some_and(|obj| {
                obj.len() == 1 && obj.get("title").is_some_and(|t| t.is_string())
            })
        })
}

#[derive(Deserialize, Serialize)]
struct Conversation {
    agent: String,
    id: String,
}

#[derive(Deserialize, Serialize)]
pub struct Reply {
    message: String,
    #[serde(default)]
    cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation: Option<Conversation>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum PaneEvent {
    Reply(Reply),
    Preview {
        target: String,
    },
    Agent {
        agent: String,
        phase: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
}

fn valid_agent(agent: &str) -> bool {
    matches!(agent, "codex" | "claude")
}

impl PaneEvent {
    // Check both CLI input and messages received from the local pipe.
    fn checked(mut self) -> Option<Self> {
        let valid = match &mut self {
            Self::Reply(reply) => {
                reply.conversation = reply
                    .conversation
                    .take()
                    .filter(|c| valid_agent(&c.agent) && valid_uuid(&c.id));
                if reply.message.trim().is_empty() {
                    let Conversation { agent, id } = reply.conversation.take()?;
                    return Some(Self::Agent {
                        agent,
                        phase: "start".into(),
                        id: Some(id),
                    });
                }
                !reply.cwd.chars().any(char::is_control)
            }
            Self::Agent { agent, phase, id } => {
                valid_agent(agent)
                    && match phase.as_str() {
                        "start" => id.as_deref().is_none_or(valid_uuid),
                        "end" => id.is_none(),
                        _ => false,
                    }
            }
            // PowerShell resolves the path in its own directory. The actual
            // preview read still goes through the resource type and size checks.
            Self::Preview { target } => {
                Path::new(target).is_absolute()
                    && crate::resources::resolve_path(target, "").is_ok()
            }
        };
        valid.then_some(self)
    }
}

fn decode_hook(bytes: &[u8], session_start: bool) -> Option<PaneEvent> {
    if bytes.len() > LIMIT {
        return None;
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let hook: Hook = serde_json::from_slice(bytes).ok()?;
    if is_codex_title(&hook) {
        return None;
    }
    let event = hook.hook_event_name.as_deref();
    if session_start {
        if !matches!(event, None | Some("SessionStart")) {
            return None;
        }
        return PaneEvent::Agent {
            agent: "claude".into(),
            phase: "start".into(),
            id: Some(hook.session_id.as_str()?.to_owned()),
        }
        .checked();
    }
    let source = match (
        hook.thread_id.as_str(),
        hook.session_id.as_str(),
        event,
        hook.kind.as_deref(),
    ) {
        (Some(id), None, None, None | Some("agent-turn-complete")) => Some(("codex", id)),
        (None, Some(id), None | Some("Stop"), _) => Some(("claude", id)),
        _ => None,
    };
    PaneEvent::Reply(Reply {
        message: hook.message.unwrap_or_default(),
        cwd: hook.cwd,
        conversation: source.map(|(agent, id)| Conversation {
            agent: agent.into(),
            id: id.into(),
        }),
    })
    .checked()
}

pub(crate) fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn pipe_name(id: &str) -> Option<String> {
    valid_uuid(id).then(|| format!(r"\\.\pipe\lumenterm-replies-{id}"))
}

// Each short-lived helper sends one length-prefixed JSON object. Waiting for
// the server to close lets pending overlapped writes finish before we exit.
async fn forward(name: &str, bytes: &[u8]) -> io::Result<()> {
    // A final hook and the launcher's end event can arrive together. The
    // surrounding timeout also bounds retries while the pipe is occupied.
    let mut client = loop {
        match ClientOptions::new().open(name) {
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
            result => break result?,
        }
    };
    client.write_u32_le(bytes.len() as u32).await?;
    client.write_all(bytes).await?;
    let _ = client.read_u8().await;
    Ok(())
}

fn helper_event(mode: &str, args: &[String]) -> Option<PaneEvent> {
    match (mode, args) {
        ("--agent", [agent, phase, rest @ ..]) if rest.len() <= 1 => PaneEvent::Agent {
            agent: agent.clone(),
            phase: phase.clone(),
            id: rest.first().cloned(),
        }
        .checked(),
        ("--preview", [target]) => PaneEvent::Preview {
            target: target.clone(),
        }
        .checked(),
        // Codex notify appends one JSON argument.
        ("--reply", [arg]) => decode_hook(arg.as_bytes(), false),
        // Claude Code passes Stop or SessionStart event JSON on stdin.
        ("--reply" | "--claude-session", []) if !io::stdin().is_terminal() => {
            let mut bytes = Vec::new();
            io::stdin()
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .ok()?;
            decode_hook(&bytes, mode == "--claude-session")
        }
        _ => None,
    }
}

/// Called before constructing Tauri. Malformed helper invocations exit quietly.
pub fn handle_cli() -> bool {
    let mut args = env::args_os().skip(1);
    let mode = args.next();
    let Some(mode @ ("--reply" | "--claude-session" | "--agent" | "--preview")) =
        mode.as_ref().and_then(|arg| arg.to_str())
    else {
        return false;
    };
    let Some(name) = args.next().and_then(|s| pipe_name(s.to_str()?)) else {
        return true;
    };
    let args: Result<Vec<_>, _> = args.map(|a| a.into_string()).collect();
    if let Some(bytes) = args
        .ok()
        .and_then(|args| helper_event(mode, &args))
        .and_then(|event| serde_json::to_vec(&event).ok())
        .filter(|b| b.len() <= LIMIT)
    {
        if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            let _ = rt.block_on(async { timeout(DEADLINE, forward(&name, &bytes)).await });
        }
    }
    true
}

#[derive(Default)]
pub struct Listeners(Mutex<HashMap<String, JoinHandle<()>>>);

impl Drop for Listeners {
    fn drop(&mut self) {
        if let Ok(map) = self.0.get_mut() {
            for handle in map.values() {
                handle.abort();
            }
        }
    }
}

fn server(name: &str) -> io::Result<NamedPipeServer> {
    ServerOptions::new()
        .reject_remote_clients(true)
        .first_pipe_instance(true)
        .max_instances(1)
        .create(name)
}

async fn receive(pipe: &mut NamedPipeServer) -> Option<PaneEvent> {
    let len = pipe.read_u32_le().await.ok()? as usize;
    if len > LIMIT {
        return None;
    }
    let mut bytes = vec![0; len];
    pipe.read_exact(&mut bytes).await.ok()?;
    serde_json::from_slice::<PaneEvent>(&bytes).ok()?.checked()
}

async fn listen(mut pipe: NamedPipeServer, output: Channel<PaneEvent>) {
    while pipe.connect().await.is_ok() {
        let event = timeout(DEADLINE, receive(&mut pipe)).await;
        let _ = pipe.disconnect();
        if let Ok(Some(event)) = event {
            if output.send(event).is_err() {
                return;
            }
        }
    }
}

#[tauri::command]
pub async fn listen_replies(
    id: String,
    output: Channel<PaneEvent>,
    state: State<'_, Listeners>,
) -> Result<(), String> {
    let name = pipe_name(&id).ok_or("Invalid session ID")?;
    let mut map = state.0.lock().map_err(|_| "Reply listener unavailable")?;
    if map.contains_key(&id) {
        return Err("Already listening for replies".into());
    }
    let pipe = server(&name).map_err(|e| e.to_string())?;
    map.insert(id, tokio::spawn(listen(pipe, output)));
    Ok(())
}

#[tauri::command]
pub fn stop_replies(id: String, state: State<'_, Listeners>) {
    if let Ok(mut map) = state.0.lock() {
        if let Some(task) = map.remove(&id) {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const ID: &str = "71f089de-3e07-421c-a168-85fd76af07de";

    fn hook(value: Value, session_start: bool) -> Option<Value> {
        let event = decode_hook(value.to_string().as_bytes(), session_start)?;
        Some(serde_json::to_value(event).unwrap())
    }

    #[test]
    fn ignore_codex_title_tasks_before_saving_or_previewing_their_thread() {
        let title = r#"{"title":"Review test results"}"#;
        let mut payload = json!({
            "type":"agent-turn-complete", "thread-id":ID,
            "input-messages":["Generate a concise, single-line task title of at most 36 characters.\n\nUser prompt:\nRun tests"],
            "last-assistant-message":title
        });
        assert!(hook(payload.clone(), false).is_none());
        payload["input-messages"] = json!([
            "Generate a concise, single-line task title.\r\n\r\nRecent conversation messages:\r\n<conversation/>"
        ]);
        assert!(hook(payload.clone(), false).is_none());
        payload["last-assistant-message"] = Value::Null;
        assert!(hook(payload.clone(), false).is_none());
        payload["last-assistant-message"] = json!(r#"{"result":"passed"}"#);
        assert!(hook(payload.clone(), false).is_some());

        payload["last-assistant-message"] = json!(title);
        for input in [
            json!(["Return only a title as JSON"]),
            json!([]),
            Value::Null,
        ] {
            payload["input-messages"] = input;
            let reply = hook(payload.clone(), false).unwrap();
            assert_eq!(reply["message"], title);
            assert_eq!(reply["conversation"]["id"], ID);
        }
        let claude =
            json!({"hook_event_name":"Stop","session_id":ID,"last_assistant_message":title});
        assert_eq!(hook(claude, false).unwrap()["message"], title);
    }

    #[test]
    fn keeps_valid_conversation_ids_but_discards_private_hook_fields() {
        for (agent, payload) in [
            (
                "codex",
                json!({"type":"agent-turn-complete","thread-id":ID,
                "last-assistant-message":"Done","input-messages":["private"]}),
            ),
            (
                "claude",
                json!({"hook_event_name":"Stop","session_id":ID,
                "last_assistant_message":"Done","transcript_path":"private"}),
            ),
        ] {
            assert_eq!(
                hook(payload, false),
                Some(json!({"message":"Done","cwd":"",
                "conversation":{"agent":agent,"id":ID}}))
            );
        }
        for invalid in [json!("--last"), json!(123), json!(format!("{ID};exit"))] {
            assert_eq!(
                hook(
                    json!({"thread-id":invalid,"last-assistant-message":"Done"}),
                    false
                ),
                Some(json!({"message":"Done","cwd":""}))
            );
            assert!(hook(json!({"session_id":invalid}), true).is_none());
        }
    }

    #[test]
    fn blank_turns_and_session_start_send_only_the_session() {
        let event = json!({"agent":"claude","phase":"start","id":ID});
        let start = json!({"hook_event_name":"SessionStart","session_id":ID,"cwd":"ignored",
            "transcript_path":"private","command":"ignored"});
        assert_eq!(hook(start.clone(), true), Some(event.clone()));
        assert!(hook(start, false).is_none());
        let stop = json!({"hook_event_name":"Stop","session_id":ID,"last_assistant_message":" "});
        assert!(hook(stop.clone(), true).is_none());
        assert_eq!(hook(stop, false), Some(event));
        assert_eq!(
            hook(json!({"thread-id":ID,"last-assistant-message":null}), false),
            Some(json!({"agent":"codex","phase":"start","id":ID}))
        );
    }

    #[test]
    fn lifecycle_args_and_pipe_events_accept_only_known_metadata() {
        let agent = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(|s| s.to_string()).collect();
            helper_event("--agent", &args).map(|e| serde_json::to_value(e).unwrap())
        };
        assert_eq!(
            agent(&["codex", "start", ID]),
            Some(json!({"agent":"codex","phase":"start","id":ID}))
        );
        assert_eq!(
            agent(&["claude", "end"]),
            Some(json!({"agent":"claude","phase":"end"}))
        );
        assert!(agent(&["codex", "start", ID, "exit"]).is_none());
        for (name, phase, id) in [
            ("cmd", "start", ID),
            ("codex", "run", ID),
            ("claude", "end", ID),
            ("codex", "start", "latest"),
        ] {
            assert!(agent(&[name, phase, id]).is_none());
            let raw = json!({"agent":name,"phase":phase,"id":id});
            assert!(serde_json::from_value::<PaneEvent>(raw)
                .unwrap()
                .checked()
                .is_none());
        }
        let raw = json!({"message":"Reply","conversation":{"agent":"claude","id":"latest"},"command":"ignored"});
        let safe = serde_json::from_value::<PaneEvent>(raw)
            .unwrap()
            .checked()
            .unwrap();
        assert_eq!(
            serde_json::to_value(safe).unwrap(),
            json!({"message":"Reply","cwd":""})
        );
    }

    #[test]
    fn accepts_only_final_text_and_directory() {
        let bytes = r#"{"type":"agent-turn-complete","input-messages":["private"],"last-assistant-message":"![雪](shot.png)","cwd":"D:\\A B"}"#;
        let Some(PaneEvent::Reply(reply)) = decode_hook(bytes.as_bytes(), false) else {
            panic!("Expected Codex reply")
        };
        assert_eq!(reply.message, "![雪](shot.png)");
        assert_eq!(reply.cwd, r"D:\A B");
        assert!(!serde_json::to_string(&reply).unwrap().contains("private"));

        let bytes = br#"{"hook_event_name":"Stop","last_assistant_message":"Hello"}"#;
        let Some(PaneEvent::Reply(reply)) = decode_hook(bytes, false) else {
            panic!("Expected Claude reply")
        };
        assert_eq!(reply.message, "Hello");
        assert!(decode_hook(br#"{"last_assistant_message":null}"#, false).is_none());
        assert!(decode_hook(&vec![b' '; LIMIT + 1], false).is_none());
        assert!(pipe_name(r"\\server\pipe\test").is_none());
    }

    #[test]
    fn previews_are_explicit_local_paths_and_never_inferred_from_hooks() {
        let target = r"D:\Images\雪 screenshot.png";
        let event = PaneEvent::Preview {
            target: target.into(),
        }
        .checked()
        .unwrap();
        let json = serde_json::to_value(event).unwrap();
        assert_eq!(json, serde_json::json!({ "target": target }));
        assert!(decode_hook(json.to_string().as_bytes(), false).is_none());
        let hook = serde_json::json!({ "target": target, "last_assistant_message": "hello" });
        let reply = decode_hook(hook.to_string().as_bytes(), false).unwrap();
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({ "message":"hello", "cwd":"" })
        );
        for target in [
            "",
            "report.html",
            "https://example.com/report.html",
            r"\\server\img.png",
            r"\\.\pipe\output",
            r"C:\NUL.jpg",
        ] {
            assert!(
                PaneEvent::Preview {
                    target: target.into()
                }
                .checked()
                .is_none(),
                "{target}"
            );
        }
    }

    #[tokio::test]
    async fn repeated_messages_use_one_local_pipe() {
        let name = pipe_name(&format!(
            "ac8102ca-3d21-4430-93be-{:012x}",
            std::process::id()
        ))
        .unwrap();
        let mut pipe = server(&name).unwrap();
        assert!(server(&name).is_err());
        for event in [
            helper_event("--agent", &["codex".into(), "start".into(), ID.into()]).unwrap(),
            PaneEvent::Reply(Reply {
                message: "First".into(),
                cwd: String::new(),
                conversation: Some(Conversation {
                    agent: "codex".into(),
                    id: ID.into(),
                }),
            }),
            PaneEvent::Preview {
                target: r"D:\Reports\Build summary.md".into(),
            },
            PaneEvent::Reply(Reply {
                message: "x".repeat(256 * 1024),
                cwd: String::new(),
                conversation: None,
            }),
        ] {
            let bytes = serde_json::to_vec(&event).unwrap();
            let receive_one = async {
                pipe.connect().await?;
                let reply = receive(&mut pipe).await.unwrap();
                pipe.disconnect()?;
                Ok::<_, io::Error>(reply)
            };
            let (reply, ()) = timeout(DEADLINE, async {
                tokio::try_join!(receive_one, forward(&name, &bytes))
            })
            .await
            .expect("Timed out receiving the reply")
            .unwrap();
            assert_eq!(serde_json::to_vec(&reply).unwrap(), bytes);
        }
    }

    #[test]
    fn preview_helpers_send_full_paths_without_echoing() {
        run_powershell(concat!(
            include_str!("prompt.ps1"),
            r#"
$ErrorActionPreference = 'Stop'
if ((Get-Command term).CommandType -ne 'Function') { throw 'Expected term function' }
$env:LUMEN_EXE = 'Test-LumenHelper'
$global:calls = 0
$global:full = (Get-Item -LiteralPath ..\docs\example.md).FullName
function Test-LumenHelper {
    if ($args.Count -ne 3 -or $args[0] -ne '--preview' -or
        $args[1] -ne $env:LUMEN_SESSION_ID -or $args[2] -ne $global:full) { throw 'Bad preview args' }
    $global:calls++
}
if ((term preview ..\docs\example.md) -or (term image ..\docs\example.md)) { throw 'Duplicate preview text' }
if ((Show-Lumen ..\docs\example.md) -ne $global:full -or $global:calls -ne 2) { throw 'Unexpected helper call count' }
"#
        ));
    }

    #[test]
    fn launchers_forward_args_and_use_ephemeral_settings() {
        run_powershell(concat!(
            include_str!("agents.ps1"),
            r#"
$ErrorActionPreference = 'Stop'
$env:LUMEN_EXE = 'Test-LumenHelper'
$global:events = @()
function Test-LumenHelper {
    if ($args.Count -ne 4 -or $args[0] -ne '--agent' -or
        $args[1] -ne $env:LUMEN_SESSION_ID) { throw 'Invalid lifecycle helper arguments' }
    $global:events += ($args[2] + ':' + $args[3])
}
function codex {
    if ($args[0] -ne '-c' -or !$args[1].Contains('notify=[') -or
        !$args[1].Contains($env:LUMEN_SESSION_ID) -or !$args[1].Contains('--reply') -or
        $args[2] -ne '--model' -or $args[3] -ne 'A B') { throw 'Bad Codex arguments' }
}
function claude {
    $global:tempSettings = $args[1]
    $settings = [IO.File]::ReadAllText($global:tempSettings) | ConvertFrom-Json
    $hook = $settings.hooks.Stop[0].hooks[0]
    $start = $settings.hooks.SessionStart[0].hooks[0]
    if ($start.command -ne $env:LUMEN_EXE -or $start.args[0] -ne '--claude-session' -or
        $start.args[1] -ne $env:LUMEN_SESSION_ID) { throw 'Bad Claude SessionStart hook' }
    if ($args[0] -ne '--settings' -or $args[2] -ne '--model' -or $args[3] -ne 'A B' -or
        $hook.command -ne $env:LUMEN_EXE.Replace('\', '/') -or
        $hook.args[0] -ne '--reply' -or $hook.args[1] -ne $env:LUMEN_SESSION_ID) {
        throw 'Bad Claude settings'
    }
}
Start-LumenCodex --model 'A B'
Start-LumenClaude --model 'A B'
if (($global:events -join ',') -ne 'codex:start,codex:end,claude:start,claude:end') { throw 'Bad lifecycle event sequence' }
if (!$global:tempSettings -or [IO.File]::Exists($global:tempSettings)) { throw 'Leaked settings' }
"#
        ));
    }

    fn run_powershell(script: &str) {
        let result = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NoLogo",
                "-NonInteractive",
                "-Command",
                script,
            ])
            .env("LUMEN_EXE", r"D:\O'Brien\My Apps\Lumen.exe")
            .env("LUMEN_SESSION_ID", "7d872ef6-752b-494b-9f9d-d1aee22639f2")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}
