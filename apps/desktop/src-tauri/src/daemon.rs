use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const HTTP_TIMEOUT: Duration = Duration::from_millis(2_000);
const STARTUP_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_millis(3_500);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRuntimeFile {
    pub version: Option<String>,
    #[allow(dead_code)]
    pub host: Option<String>,
    #[allow(dead_code)]
    pub port: Option<u16>,
    pub base_url: String,
    pub ws_url: Option<String>,
    pub token: String,
    pub pid: Option<u32>,
    #[allow(dead_code)]
    pub started_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonHealthPayload {
    ok: Option<bool>,
    version: Option<String>,
    pid: Option<u32>,
    approval_mode: Option<String>,
}

/// Returned to the trusted Tauri webview via `get_daemon_runtime` IPC.
/// Never logged or emitted to external channels.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRuntimeResponse {
    pub base_url: String,
    pub ws_url: String,
    pub token: String,
    pub managed: bool,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub approval_mode: Option<String>,
}

/// Safe non-sensitive daemon status (never contains bearer tokens).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDaemonStatus {
    pub running: bool,
    pub managed: bool,
    pub base_url: Option<String>,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub approval_mode: Option<String>,
    pub daemon_script: Option<String>,
    pub last_error: Option<String>,
}

struct ManagedChild {
    child: Child,
    /// Kept open so `--exit-on-stdin-close` triggers graceful shutdown if this desktop app exits.
    stdin_keepalive: Option<ChildStdin>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Default)]
struct DaemonState {
    managed_child: Option<ManagedChild>,
    active_runtime: Option<DaemonRuntimeResponse>,
    daemon_script: Option<String>,
    last_error: Option<String>,
}

pub struct DaemonManager {
    /// Serializes start/restart/stop transitions so concurrent warmup & IPC calls never spawn duplicate daemons.
    lifecycle_lock: Mutex<()>,
    state: Mutex<DaemonState>,
}

impl Default for DaemonManager {
    fn default() -> Self {
        Self::new()
    }
}

impl DaemonManager {
    pub fn new() -> Self {
        Self {
            lifecycle_lock: Mutex::new(()),
            state: Mutex::new(DaemonState::default()),
        }
    }

    /// Resolves the runtime file path matching `@agentmesh/core-daemon`'s `defaultDaemonRuntimeFilePath()`.
    pub fn runtime_file_path() -> PathBuf {
        if let Ok(dir) = env::var("AGENTMESH_RUNTIME_DIR") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("daemon.runtime.json");
            }
        }
        let home = env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home)
            .join(".agentmesh")
            .join("daemon.runtime.json")
    }

    /// Returns an already-healthy daemon runtime, attaches to an existing local daemon,
    /// or spawns a managed `agentmesh-daemon` child process and waits until healthy.
    pub fn ensure_running(
        &self,
        resource_dir: Option<&Path>,
    ) -> Result<DaemonRuntimeResponse, String> {
        let _lifecycle_guard = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned")?;

        // 1. Check if we already hold a live active runtime (managed or attached).
        let cached = {
            let mut guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
            // Clean up exited managed child if it crashed in the background
            if let Some(mc) = guard.managed_child.as_mut() {
                if let Ok(Some(_)) = mc.child.try_wait() {
                    guard.managed_child = None;
                    guard.active_runtime = None;
                }
            }
            guard.active_runtime.clone()
        };

        if let Some(rt) = cached {
            if let Ok(health) = probe_daemon_health(&rt.base_url, &rt.token) {
                let updated = DaemonRuntimeResponse {
                    version: health.version.or(rt.version),
                    pid: health.pid.or(rt.pid),
                    approval_mode: health.approval_mode.or(rt.approval_mode),
                    ..rt
                };
                if let Ok(mut guard) = self.state.lock() {
                    guard.active_runtime = Some(updated.clone());
                    guard.last_error = None;
                }
                return Ok(updated);
            }
        }

        // 2. Probe existing `~/.agentmesh/daemon.runtime.json` (e.g. started externally or already alive).
        let runtime_path = Self::runtime_file_path();
        if let Ok(file_rt) = read_runtime_file(&runtime_path) {
            if let Ok(health) = probe_daemon_health(&file_rt.base_url, &file_rt.token) {
                let managed = {
                    let guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
                    guard
                        .managed_child
                        .as_ref()
                        .map(|mc| Some(mc.child.id()) == file_rt.pid)
                        .unwrap_or(false)
                };
                let resolved = build_runtime_response(file_rt, health, managed)?;
                if let Ok(mut guard) = self.state.lock() {
                    guard.active_runtime = Some(resolved.clone());
                    guard.last_error = None;
                }
                return Ok(resolved);
            }
        }

        // 3. No healthy daemon found — spawn a managed local daemon.
        self.spawn_managed_and_wait(resource_dir)
    }

    /// Gracefully stops the current daemon (managed or external via authenticated shutdown endpoint)
    /// and starts a fresh managed `agentmesh-daemon` process.
    pub fn restart(&self, resource_dir: Option<&Path>) -> Result<DaemonRuntimeResponse, String> {
        let _lifecycle_guard = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned")?;

        let previous = {
            let guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
            guard.active_runtime.clone()
        };

        // First stop any child we directly own.
        self.stop_managed_inner();

        // If an external daemon was attached, request authenticated graceful shutdown and wait briefly.
        if let Some(prev) = previous {
            if !prev.managed {
                let _ = request_daemon_shutdown(&prev.base_url, &prev.token);
                let deadline = Instant::now() + SHUTDOWN_WAIT_TIMEOUT;
                while Instant::now() < deadline {
                    if probe_daemon_health(&prev.base_url, &prev.token).is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(120));
                }
            }
        }

        if let Ok(mut guard) = self.state.lock() {
            guard.active_runtime = None;
        }

        self.spawn_managed_and_wait(resource_dir)
    }

    /// Gracefully stops the daemon child process ONLY if this desktop shell spawned and owns it.
    pub fn stop_managed_if_owned(&self) {
        let Ok(_lifecycle_guard) = self.lifecycle_lock.lock() else {
            return;
        };
        self.stop_managed_inner();
    }

    fn stop_managed_inner(&self) {
        let (taken_child, active_rt) = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            let child = guard.managed_child.take();
            let rt = if child.is_some() {
                guard.active_runtime.take()
            } else {
                None
            };
            (child, rt)
        };

        let Some(mut managed) = taken_child else {
            return;
        };

        // 1. Trigger authenticated graceful HTTP shutdown (flushes SQLite & removes runtime file)
        if let Some(rt) = active_rt {
            let _ = request_daemon_shutdown(&rt.base_url, &rt.token);
        }

        // 2. Close piped stdin so `--exit-on-stdin-close` also triggers graceful shutdown
        drop(managed.stdin_keepalive.take());

        // 3. Wait up to SHUTDOWN_WAIT_TIMEOUT for clean process exit
        let deadline = Instant::now() + SHUTDOWN_WAIT_TIMEOUT;
        loop {
            match managed.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                Err(_) => break,
            }
        }

        // 4. Hard kill fallback if daemon did not exit in time
        let _ = managed.child.kill();
        let _ = managed.child.wait();
    }

    /// Updates Daemon approval mode (`manual` or `auto`) directly from Rust (used by system tray).
    pub fn set_approval_mode(&self, mode: &str) -> Result<String, String> {
        if mode != "manual" && mode != "auto" {
            return Err(format!("Invalid approval mode: {mode}"));
        }

        let runtime = {
            let guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
            guard.active_runtime.clone()
        };

        let rt = match runtime {
            Some(rt) => rt,
            None => {
                let file_rt = read_runtime_file(&Self::runtime_file_path())?;
                let health = probe_daemon_health(&file_rt.base_url, &file_rt.token)?;
                build_runtime_response(file_rt, health, false)?
            }
        };

        let body = serde_json::json!({ "mode": mode }).to_string();
        let resp = loopback_http_request(
            "PUT",
            &rt.base_url,
            "/api/settings/approval-mode",
            &rt.token,
            Some(&body),
            HTTP_TIMEOUT,
        )?;
        if resp.status_code != 200 {
            return Err(format!(
                "Daemon rejected approval mode update (HTTP {})",
                resp.status_code
            ));
        }

        let parsed: serde_json::Value =
            serde_json::from_str(&resp.body).unwrap_or_else(|_| serde_json::json!({ "mode": mode }));
        let confirmed = parsed
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or(mode)
            .to_string();

        if let Ok(mut guard) = self.state.lock() {
            if let Some(active) = guard.active_runtime.as_mut() {
                active.approval_mode = Some(confirmed.clone());
            }
        }

        Ok(confirmed)
    }

    /// Returns a non-sensitive snapshot of daemon lifecycle state (safe for UI/logging).
    pub fn get_status(&self) -> DesktopDaemonStatus {
        let Ok(guard) = self.state.lock() else {
            return DesktopDaemonStatus {
                running: false,
                managed: false,
                base_url: None,
                pid: None,
                version: None,
                approval_mode: None,
                daemon_script: None,
                last_error: Some("Daemon state lock unavailable".to_string()),
            };
        };

        if let Some(rt) = &guard.active_runtime {
            DesktopDaemonStatus {
                running: true,
                managed: rt.managed,
                base_url: Some(rt.base_url.clone()),
                pid: rt.pid,
                version: rt.version.clone(),
                approval_mode: rt.approval_mode.clone(),
                daemon_script: guard.daemon_script.clone(),
                last_error: guard.last_error.clone(),
            }
        } else {
            DesktopDaemonStatus {
                running: false,
                managed: guard.managed_child.is_some(),
                base_url: None,
                pid: guard.managed_child.as_ref().map(|m| m.child.id()),
                version: None,
                approval_mode: None,
                daemon_script: guard.daemon_script.clone(),
                last_error: guard.last_error.clone(),
            }
        }
    }

    fn spawn_managed_and_wait(
        &self,
        resource_dir: Option<&Path>,
    ) -> Result<DaemonRuntimeResponse, String> {
        let launch = resolve_daemon_launch(resource_dir)?;
        let runtime_path = Self::runtime_file_path();

        let mut cmd = match &launch {
            DaemonLaunchSpec::NodeScript { node_bin, script } => {
                let mut c = Command::new(node_bin);
                c.arg(script);
                if let Some(parent) = script.parent() {
                    c.current_dir(parent);
                }
                c
            }
            DaemonLaunchSpec::CliExecutable(bin) => Command::new(bin),
        };

        cmd.arg("--exit-on-stdin-close")
            .arg("--fallback-port")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|err| {
            let msg = format!("Failed to spawn agentmesh-daemon ({launch:?}): {err}");
            if let Ok(mut guard) = self.state.lock() {
                guard.last_error = Some(msg.clone());
            }
            msg
        })?;

        let child_pid = child.id();
        let stdin_keepalive = child.stdin.take();
        let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(12)));

        if let Some(stderr) = child.stderr.take() {
            let tail_clone = Arc::clone(&stderr_tail);
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(mut tail) = tail_clone.lock() {
                        if tail.len() >= 10 {
                            tail.pop_front();
                        }
                        tail.push_back(trimmed.to_string());
                    }
                }
            });
        }

        let script_desc = launch.display_path();
        {
            let mut guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
            guard.daemon_script = Some(script_desc);
            guard.managed_child = Some(ManagedChild {
                child,
                stdin_keepalive,
                stderr_tail: Arc::clone(&stderr_tail),
            });
            guard.last_error = None;
        }

        // Wait until our spawned child writes `daemon.runtime.json` with matching PID and passes `/api/health`.
        let deadline = Instant::now() + STARTUP_WAIT_TIMEOUT;
        while Instant::now() < deadline {
            // Check if child exited prematurely
            let early_exit = {
                let mut guard = self.state.lock().map_err(|_| "Daemon state lock poisoned")?;
                if let Some(mc) = guard.managed_child.as_mut() {
                    match mc.child.try_wait() {
                        Ok(Some(status)) => {
                            let tail = mc
                                .stderr_tail
                                .lock()
                                .map(|q| q.iter().cloned().collect::<Vec<_>>().join(" | "))
                                .unwrap_or_default();
                            guard.managed_child = None;
                            Some(format!(
                                "agentmesh-daemon exited prematurely ({status}){}",
                                if tail.is_empty() {
                                    String::new()
                                } else {
                                    format!(": {tail}")
                                }
                            ))
                        }
                        _ => None,
                    }
                } else {
                    Some("Managed daemon process handle disappeared during startup".to_string())
                }
            };

            if let Some(err_msg) = early_exit {
                if let Ok(mut guard) = self.state.lock() {
                    guard.last_error = Some(err_msg.clone());
                }
                return Err(err_msg);
            }

            if let Ok(file_rt) = read_runtime_file(&runtime_path) {
                let pid_matches = file_rt.pid == Some(child_pid);
                if pid_matches {
                    if let Ok(health) = probe_daemon_health(&file_rt.base_url, &file_rt.token) {
                        let resolved = build_runtime_response(file_rt, health, true)?;
                        if let Ok(mut guard) = self.state.lock() {
                            guard.active_runtime = Some(resolved.clone());
                            guard.last_error = None;
                        }
                        return Ok(resolved);
                    }
                }
            }

            thread::sleep(Duration::from_millis(150));
        }

        // Timed out — stop the wedged child cleanly
        self.stop_managed_inner();
        let stderr_note = stderr_tail
            .lock()
            .map(|q| q.iter().cloned().collect::<Vec<_>>().join(" | "))
            .unwrap_or_default();
        let timeout_msg = format!(
            "Timed out waiting for agentmesh-daemon to become healthy after {}s{}",
            STARTUP_WAIT_TIMEOUT.as_secs(),
            if stderr_note.is_empty() {
                String::new()
            } else {
                format!(" ({stderr_note})")
            }
        );
        if let Ok(mut guard) = self.state.lock() {
            guard.last_error = Some(timeout_msg.clone());
        }
        Err(timeout_msg)
    }
}

#[derive(Debug, Clone)]
enum DaemonLaunchSpec {
    NodeScript { node_bin: PathBuf, script: PathBuf },
    CliExecutable(PathBuf),
}

impl DaemonLaunchSpec {
    fn display_path(&self) -> String {
        match self {
            Self::NodeScript { script, .. } => script.to_string_lossy().to_string(),
            Self::CliExecutable(bin) => bin.to_string_lossy().to_string(),
        }
    }
}

fn find_node_binary() -> PathBuf {
    if let Ok(explicit) = env::var("AGENTMESH_NODE_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return p;
        }
    }

    // Prefer `node` / `node.exe` resolved via PATH
    if let Ok(path_env) = env::var("PATH") {
        for dir in env::split_paths(&path_env) {
            #[cfg(windows)]
            let candidate = dir.join("node.exe");
            #[cfg(not(windows))]
            let candidate = dir.join("node");
            if candidate.is_file() {
                return candidate;
            }
        }
    }

    // Standard Windows fallback install directories
    #[cfg(windows)]
    {
        let mut fallbacks: Vec<PathBuf> = Vec::new();
        if let Ok(program_files) = env::var("ProgramFiles") {
            fallbacks.push(PathBuf::from(program_files).join("nodejs").join("node.exe"));
        }
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            fallbacks.push(
                PathBuf::from(local_app_data)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe"),
            );
        }
        fallbacks.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));

        for p in fallbacks {
            if p.is_file() {
                return p;
            }
        }
    }

    PathBuf::from("node")
}

fn find_script_walking_up(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    for _ in 0..8 {
        let dir = current?;
        let candidate = dir
            .join("packages")
            .join("core-daemon")
            .join("dist")
            .join("cli.js");
        if candidate.is_file() {
            return Some(candidate);
        }
        current = dir.parent();
    }
    None
}

fn resolve_daemon_launch(resource_dir: Option<&Path>) -> Result<DaemonLaunchSpec, String> {
    let node_bin = find_node_binary();

    // 1. Explicit environment override
    if let Ok(explicit) = env::var("AGENTMESH_DAEMON_SCRIPT") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Ok(DaemonLaunchSpec::NodeScript {
                node_bin,
                script: p,
            });
        }
    }

    // 2. Walk up from current executable (covers `target/debug`, `target/release`, monorepo runs)
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let bundled_sibling = exe_dir.join("daemon").join("cli.js");
            if bundled_sibling.is_file() {
                return Ok(DaemonLaunchSpec::NodeScript {
                    node_bin,
                    script: bundled_sibling,
                });
            }
            if let Some(found) = find_script_walking_up(exe_dir) {
                return Ok(DaemonLaunchSpec::NodeScript {
                    node_bin,
                    script: found,
                });
            }
        }
    }

    // 3. Tauri resource directory (installed package layout)
    if let Some(res_dir) = resource_dir {
        for rel in [
            PathBuf::from("daemon").join("cli.js"),
            PathBuf::from("packages")
                .join("core-daemon")
                .join("dist")
                .join("cli.js"),
        ] {
            let candidate = res_dir.join(rel);
            if candidate.is_file() {
                return Ok(DaemonLaunchSpec::NodeScript {
                    node_bin,
                    script: candidate,
                });
            }
        }
    }

    // 4. Walk up from current working directory (`tauri dev`, CLI launches)
    if let Ok(cwd) = env::current_dir() {
        if let Some(found) = find_script_walking_up(&cwd) {
            return Ok(DaemonLaunchSpec::NodeScript {
                node_bin,
                script: found,
            });
        }
    }

    // 5. Dev-machine workspace fallback (helps installed/copied desktop binaries locate local monorepo daemon)
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(found) = find_script_walking_up(&manifest_dir) {
        return Ok(DaemonLaunchSpec::NodeScript {
            node_bin,
            script: found,
        });
    }

    // 6. Fallback to global `agentmesh-daemon` binary on PATH
    if let Ok(path_env) = env::var("PATH") {
        for dir in env::split_paths(&path_env) {
            #[cfg(windows)]
            let names = ["agentmesh-daemon.cmd", "agentmesh-daemon.exe"];
            #[cfg(not(windows))]
            let names = ["agentmesh-daemon"];
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Ok(DaemonLaunchSpec::CliExecutable(candidate));
                }
            }
        }
    }

    Err(
        "Unable to locate packages/core-daemon/dist/cli.js or agentmesh-daemon on PATH. Run `bun run build` first or set AGENTMESH_DAEMON_SCRIPT."
            .to_string(),
    )
}

fn read_runtime_file(path: &Path) -> Result<DaemonRuntimeFile, String> {
    let raw = fs::read_to_string(path).map_err(|_| "daemon.runtime.json not readable".to_string())?;
    let parsed: DaemonRuntimeFile =
        serde_json::from_str(&raw).map_err(|_| "daemon.runtime.json has invalid JSON".to_string())?;
    if parsed.token.trim().is_empty() {
        return Err("daemon.runtime.json missing token".to_string());
    }
    // Validate loopback strictly before using
    parse_loopback_base_url(&parsed.base_url)?;
    Ok(parsed)
}

fn build_runtime_response(
    file: DaemonRuntimeFile,
    health: DaemonHealthPayload,
    managed: bool,
) -> Result<DaemonRuntimeResponse, String> {
    let (host, port) = parse_loopback_base_url(&file.base_url)?;
    let normalized_host = if host == "::1" {
        "[::1]".to_string()
    } else {
        host
    };
    let base_url = format!("http://{normalized_host}:{port}");
    let ws_url = file
        .ws_url
        .filter(|u| u.starts_with("ws://"))
        .unwrap_or_else(|| format!("ws://{normalized_host}:{port}/ws"));

    Ok(DaemonRuntimeResponse {
        base_url,
        ws_url,
        token: file.token,
        managed,
        pid: health.pid.or(file.pid),
        version: health.version.or(file.version),
        approval_mode: health.approval_mode,
    })
}

fn probe_daemon_health(base_url: &str, token: &str) -> Result<DaemonHealthPayload, String> {
    let resp = loopback_http_request("GET", base_url, "/api/health", token, None, HTTP_TIMEOUT)?;
    if resp.status_code != 200 {
        return Err(format!("Daemon health returned HTTP {}", resp.status_code));
    }
    let parsed: DaemonHealthPayload =
        serde_json::from_str(&resp.body).map_err(|_| "Invalid /api/health JSON".to_string())?;
    if parsed.ok != Some(true) {
        return Err("Daemon reported ok != true".to_string());
    }
    Ok(parsed)
}

fn request_daemon_shutdown(base_url: &str, token: &str) -> Result<(), String> {
    let resp = loopback_http_request(
        "POST",
        base_url,
        "/api/system/shutdown",
        token,
        None,
        Duration::from_millis(1_500),
    )?;
    if resp.status_code == 202 || resp.status_code == 200 {
        Ok(())
    } else {
        Err(format!("Daemon shutdown returned HTTP {}", resp.status_code))
    }
}

/// Strictly validates that `base_url` is a plain HTTP loopback URL (`127.0.0.1`, `localhost`, or `[::1]`).
/// Prevents bearer tokens from ever leaving the local loopback interface.
pub fn parse_loopback_base_url(base_url: &str) -> Result<(String, u16), String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| "Daemon baseUrl must use http:// loopback scheme".to_string())?;

    if rest.contains('/') || rest.contains('?') || rest.contains('#') || rest.contains('@') {
        return Err("Daemon baseUrl must not contain path, query, fragment, or userinfo".to_string());
    }

    let (host, port_str) = if let Some(bracketed) = rest.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| "Invalid IPv6 host in daemon baseUrl".to_string())?;
        let host = &bracketed[..end];
        let after = &bracketed[end + 1..];
        let port_str = after
            .strip_prefix(':')
            .ok_or_else(|| "Daemon baseUrl must include explicit port".to_string())?;
        (host.to_ascii_lowercase(), port_str)
    } else {
        let (h, p) = rest
            .rsplit_once(':')
            .ok_or_else(|| "Daemon baseUrl must include explicit port".to_string())?;
        (h.to_ascii_lowercase(), p)
    };

    if host != "127.0.0.1" && host != "localhost" && host != "::1" {
        return Err(format!("Refusing non-loopback daemon host: {host}"));
    }

    let port: u16 = port_str
        .parse()
        .map_err(|_| "Invalid port number in daemon baseUrl".to_string())?;
    if port == 0 {
        return Err("Daemon port cannot be 0".to_string());
    }

    Ok((host, port))
}

#[derive(Debug)]
pub struct LoopbackHttpResponse {
    pub status_code: u16,
    pub body: String,
}

/// Minimal zero-dependency HTTP/1.1 client restricted exclusively to loopback addresses.
pub fn loopback_http_request(
    method: &str,
    base_url: &str,
    path: &str,
    bearer_token: &str,
    json_body: Option<&str>,
    timeout: Duration,
) -> Result<LoopbackHttpResponse, String> {
    let (host, port) = parse_loopback_base_url(base_url)?;
    let ip: IpAddr = if host == "::1" {
        IpAddr::V6(Ipv6Addr::LOCALHOST)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };
    let addr = SocketAddr::new(ip, port);

    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|err| format!("Unable to connect to local daemon at {addr}: {err}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let host_header = if host == "::1" {
        format!("[::1]:{port}")
    } else {
        format!("{host}:{port}")
    };

    let mut req = String::with_capacity(256);
    req.push_str(&format!("{method} {path} HTTP/1.1\r\n"));
    req.push_str(&format!("Host: {host_header}\r\n"));
    req.push_str(&format!("Authorization: Bearer {bearer_token}\r\n"));
    req.push_str("Accept: application/json\r\n");
    req.push_str("Connection: close\r\n");
    if let Some(body) = json_body {
        req.push_str("Content-Type: application/json; charset=utf-8\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
        req.push_str("\r\n");
        req.push_str(body);
    } else {
        req.push_str("Content-Length: 0\r\n\r\n");
    }

    stream
        .write_all(req.as_bytes())
        .map_err(|err| format!("Failed writing request to local daemon: {err}"))?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|err| format!("Failed reading response from local daemon: {err}"))?;

    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<LoopbackHttpResponse, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from daemon".to_string())?;
    let head = std::str::from_utf8(&raw[..split])
        .map_err(|_| "Non-UTF8 HTTP response headers".to_string())?;
    let body_bytes = &raw[split + 4..];

    let mut lines = head.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "Missing HTTP status line".to_string())?;
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "Invalid HTTP status code".to_string())?;

    let mut is_chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }

    let decoded = if is_chunked {
        decode_chunked_body(body_bytes)?
    } else {
        body_bytes.to_vec()
    };

    let body = String::from_utf8_lossy(&decoded).to_string();
    Ok(LoopbackHttpResponse { status_code, body })
}

fn decode_chunked_body(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let crlf = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "Malformed chunked HTTP body".to_string())?;
        let size_str = std::str::from_utf8(&data[..crlf])
            .map_err(|_| "Invalid chunk size".to_string())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| "Invalid hex chunk size".to_string())?;
        data = &data[crlf + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size + 2 {
            return Err("Truncated chunked HTTP body".to_string());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn validates_strict_loopback_base_urls() {
        assert_eq!(
            parse_loopback_base_url("http://127.0.0.1:47821").unwrap(),
            ("127.0.0.1".to_string(), 47821)
        );
        assert_eq!(
            parse_loopback_base_url("http://localhost:47821/").unwrap(),
            ("localhost".to_string(), 47821)
        );
        assert_eq!(
            parse_loopback_base_url("http://[::1]:47821").unwrap(),
            ("::1".to_string(), 47821)
        );

        // Must reject non-loopback or non-http URLs
        assert!(parse_loopback_base_url("https://127.0.0.1:47821").is_err());
        assert!(parse_loopback_base_url("http://192.168.1.10:47821").is_err());
        assert!(parse_loopback_base_url("http://example.com:47821").is_err());
        assert!(parse_loopback_base_url("http://127.0.0.1.evil.com:47821").is_err());
        assert!(parse_loopback_base_url("http://127.0.0.1:0").is_err());
    }

    #[test]
    fn loopback_http_client_handles_json_and_chunked_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = conn.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(req.contains("PUT /api/settings/approval-mode HTTP/1.1"));
            assert!(req.contains("Authorization: Bearer secret-test-token"));
            assert!(req.contains(r#"{"mode":"auto"}"#));

            let body = r#"{"mode":"auto"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                body.len(),
                body
            );
            conn.write_all(resp.as_bytes()).unwrap();
        });

        let res = loopback_http_request(
            "PUT",
            &format!("http://127.0.0.1:{port}"),
            "/api/settings/approval-mode",
            "secret-test-token",
            Some(r#"{"mode":"auto"}"#),
            Duration::from_secs(2),
        )
        .unwrap();

        assert_eq!(res.status_code, 200);
        assert_eq!(res.body, r#"{"mode":"auto"}"#);
        handle.join().unwrap();
    }
}
