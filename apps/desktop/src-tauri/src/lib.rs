mod daemon;
mod tray;

use daemon::{DaemonManager, DaemonRuntimeResponse, DesktopDaemonStatus};
use serde::Serialize;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, RunEvent, UserAttentionType, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_notification::NotificationExt;
use tray::TrayController;

pub const EVENT_NAVIGATE: &str = "agentmesh://navigate";
pub const EVENT_DAEMON_RESTARTED: &str = "agentmesh://daemon-restarted";
pub const EVENT_APPROVAL_MODE_CHANGED: &str = "agentmesh://approval-mode-changed";
pub const EVENT_AUTOSTART_CHANGED: &str = "agentmesh://autostart-changed";

#[derive(Default)]
pub struct AppLifecycle {
    quitting: AtomicBool,
}

impl AppLifecycle {
    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopShellStatus {
    pub daemon: DesktopDaemonStatus,
    pub autostart_enabled: bool,
    pub tray_active: bool,
    pub platform: &'static str,
}

pub fn show_and_focus_main_window(app: &AppHandle<Wry>, navigate_tab: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Some(tab) = navigate_tab {
        let _ = app.emit(EVENT_NAVIGATE, json!({ "tab": tab }));
    }
}

/// Ensures local `agentmesh-daemon` is running (attaching to existing or spawning managed child)
/// and returns its loopback endpoint & bearer token directly to the trusted desktop webview.
#[tauri::command]
async fn get_daemon_runtime(app: AppHandle<Wry>) -> Result<DaemonRuntimeResponse, String> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resource_dir = app_clone.path().resource_dir().ok();
        let daemon = app_clone.state::<DaemonManager>();
        let runtime = daemon.ensure_running(resource_dir.as_deref())?;
        if let Some(mode) = runtime.approval_mode.as_deref() {
            app_clone
                .state::<TrayController>()
                .sync_state(Some(mode), None);
        }
        Ok(runtime)
    })
    .await
    .map_err(|err| format!("Failed joining daemon runtime task: {err}"))?
}

/// Non-sensitive desktop shell status snapshot (safe to render in UI).
#[tauri::command]
fn get_desktop_status(app: AppHandle<Wry>) -> DesktopShellStatus {
    let daemon_status = app.state::<DaemonManager>().get_status();
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let tray_active = app.state::<TrayController>().is_active();

    DesktopShellStatus {
        daemon: daemon_status,
        autostart_enabled,
        tray_active,
        platform: std::env::consts::OS,
    }
}

/// Gracefully restarts the local daemon and notifies the frontend to refresh its session.
#[tauri::command]
async fn restart_daemon(app: AppHandle<Wry>) -> Result<DaemonRuntimeResponse, String> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resource_dir = app_clone.path().resource_dir().ok();
        let daemon = app_clone.state::<DaemonManager>();
        let runtime = daemon.restart(resource_dir.as_deref())?;
        if let Some(mode) = runtime.approval_mode.as_deref() {
            app_clone
                .state::<TrayController>()
                .sync_state(Some(mode), None);
        }
        // Emit non-sensitive restart notification (no token in event payload)
        let _ = app_clone.emit(
            EVENT_DAEMON_RESTARTED,
            json!({
                "ok": true,
                "baseUrl": runtime.base_url,
                "pid": runtime.pid,
                "managed": runtime.managed,
            }),
        );
        Ok(runtime)
    })
    .await
    .map_err(|err| format!("Failed joining daemon restart task: {err}"))?
}

/// Synchronizes Windows system tray menu checkmarks, pending badge count, and tooltip with live UI state.
#[tauri::command]
fn sync_tray_state(
    app: AppHandle<Wry>,
    approval_mode: Option<String>,
    pending_approvals: Option<u32>,
) {
    app.state::<TrayController>()
        .sync_state(approval_mode.as_deref(), pending_approvals);
}

#[tauri::command]
fn get_autostart_enabled(app: AppHandle<Wry>) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|err| format!("Failed reading autostart state: {err}"))
}

#[tauri::command]
fn set_autostart_enabled(app: AppHandle<Wry>, enabled: bool) -> Result<bool, String> {
    let autolaunch = app.autolaunch();
    if enabled {
        autolaunch
            .enable()
            .map_err(|err| format!("Failed enabling autostart: {err}"))?;
    } else {
        autolaunch
            .disable()
            .map_err(|err| format!("Failed disabling autostart: {err}"))?;
    }
    let confirmed = autolaunch.is_enabled().unwrap_or(enabled);
    app.state::<TrayController>().sync_autostart(confirmed);
    let _ = app.emit(EVENT_AUTOSTART_CHANGED, json!({ "enabled": confirmed }));
    Ok(confirmed)
}

/// Dispatches a native Windows Toast notification when a new execution plan awaits approval,
/// and highlights the desktop window/taskbar so the user can approve promptly.
#[tauri::command]
fn notify_pending_approval(
    app: AppHandle<Wry>,
    plan_id: String,
    title: String,
    node_count: u32,
    detail: Option<String>,
) -> Result<(), String> {
    let notif_title = format!("AgentMesh · 待审批执行计划 ({node_count} 个节点)");
    let notif_body = match detail {
        Some(extra) if !extra.trim().is_empty() => format!("{title}\n{extra}"),
        _ => format!("{title}（点击托盘图标或打开任务中心审批）"),
    };

    let show_res = app
        .notification()
        .builder()
        .title(&notif_title)
        .body(&notif_body)
        .show();

    // Gently draw attention if the window is visible but unfocused
    if let Some(window) = app.get_webview_window("main") {
        let is_focused = window.is_focused().unwrap_or(false);
        if !is_focused {
            let _ = window.request_user_attention(Some(UserAttentionType::Informational));
        }
    }

    // Keep track of plan_id in debug/diagnostics only (never secrets)
    let _ = plan_id;

    show_res.map_err(|err| format!("Failed displaying native notification: {err}"))
}

#[tauri::command]
fn show_main_window(app: AppHandle<Wry>, tab: Option<String>) {
    show_and_focus_main_window(&app, tab.as_deref());
}

#[tauri::command]
fn quit_desktop_app(app: AppHandle<Wry>) {
    app.state::<AppLifecycle>().mark_quitting();
    app.state::<DaemonManager>().stop_managed_if_owned();
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_minimized = std::env::args().any(|arg| arg == "--minimized");

    let app = tauri::Builder::default()
        // Single-instance plugin MUST be registered first per Tauri v2 specification
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_and_focus_main_window(app, None);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .manage(AppLifecycle::default())
        .manage(DaemonManager::new())
        .manage(TrayController::new())
        .setup(move |app| {
            let handle = app.handle();

            // Initialize Windows system tray
            tray::setup_tray(handle)?;

            // When launched via Windows autostart (`--minimized`), remain tucked quietly in tray
            if start_minimized {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            // Warm up Daemon lifecycle in the background immediately so cold start feels instant
            let warm_handle = handle.clone();
            std::thread::spawn(move || {
                let resource_dir = warm_handle.path().resource_dir().ok();
                let daemon = warm_handle.state::<DaemonManager>();
                if let Ok(rt) = daemon.ensure_running(resource_dir.as_deref()) {
                    if let Some(mode) = rt.approval_mode.as_deref() {
                        warm_handle
                            .state::<TrayController>()
                            .sync_state(Some(mode), None);
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let lifecycle = window.app_handle().state::<AppLifecycle>();
                    if !lifecycle.is_quitting() {
                        // Hide to Windows system tray instead of terminating daemon & live monitor
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_runtime,
            get_desktop_status,
            restart_daemon,
            sync_tray_state,
            get_autostart_enabled,
            set_autostart_enabled,
            notify_pending_approval,
            show_main_window,
            quit_desktop_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building AgentMesh Tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if !app_handle.state::<AppLifecycle>().is_quitting() {
                // Stay resident in system tray when main window is hidden
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            app_handle.state::<DaemonManager>().stop_managed_if_owned();
        }
        _ => {}
    });
}
