use crate::{
    daemon::DaemonManager, show_and_focus_main_window, AppLifecycle, EVENT_APPROVAL_MODE_CHANGED,
    EVENT_AUTOSTART_CHANGED, EVENT_DAEMON_RESTARTED, EVENT_NAVIGATE,
};
use serde_json::json;
use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Wry,
};
use tauri_plugin_autostart::ManagerExt;

const TRAY_ID: &str = "agentmesh-tray";

const MENU_OPEN_DASHBOARD: &str = "open_dashboard";
const MENU_OPEN_APPROVALS: &str = "open_approvals";
const MENU_MODE_MANUAL: &str = "mode_manual";
const MENU_MODE_AUTO: &str = "mode_auto";
const MENU_RESTART_DAEMON: &str = "restart_daemon";
const MENU_TOGGLE_AUTOSTART: &str = "toggle_autostart";
const MENU_QUIT: &str = "quit_app";

struct TrayItems {
    tray: TrayIcon<Wry>,
    open_approvals: MenuItem<Wry>,
    mode_manual: CheckMenuItem<Wry>,
    mode_auto: CheckMenuItem<Wry>,
    toggle_autostart: CheckMenuItem<Wry>,
    current_mode: String,
    pending_approvals: u32,
}

#[derive(Default)]
pub struct TrayController {
    inner: Mutex<Option<TrayItems>>,
}

impl TrayController {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub fn sync_state(&self, approval_mode: Option<&str>, pending_approvals: Option<u32>) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        let Some(items) = guard.as_mut() else {
            return;
        };

        if let Some(mode) = approval_mode {
            if mode == "manual" || mode == "auto" {
                items.current_mode = mode.to_string();
                let _ = items.mode_manual.set_checked(mode == "manual");
                let _ = items.mode_auto.set_checked(mode == "auto");
            }
        }

        if let Some(count) = pending_approvals {
            items.pending_approvals = count;
            let label = if count > 0 {
                format!("查看待审批计划 ({count} 个待审)")
            } else {
                "查看待审批计划".to_string()
            };
            let _ = items.open_approvals.set_text(label);
        }

        let mode_label = if items.current_mode == "auto" {
            "全自动模式"
        } else {
            "人工审批模式"
        };
        let tooltip = if items.pending_approvals > 0 {
            format!(
                "AgentMesh · {mode_label} · {} 个计划待审批（点击打开）",
                items.pending_approvals
            )
        } else {
            format!("AgentMesh — AI Agent 编排监控中枢 · {mode_label}")
        };
        let _ = items.tray.set_tooltip(Some(&tooltip));
    }

    pub fn sync_autostart(&self, enabled: bool) {
        let Ok(guard) = self.inner.lock() else {
            return;
        };
        if let Some(items) = guard.as_ref() {
            let _ = items.toggle_autostart.set_checked(enabled);
        }
    }
}

pub fn setup_tray(app: &AppHandle<Wry>) -> tauri::Result<()> {
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);

    let open_dashboard = MenuItem::with_id(
        app,
        MENU_OPEN_DASHBOARD,
        "打开监控面板",
        true,
        None::<&str>,
    )?;
    let open_approvals = MenuItem::with_id(
        app,
        MENU_OPEN_APPROVALS,
        "查看待审批计划",
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let mode_manual = CheckMenuItem::with_id(
        app,
        MENU_MODE_MANUAL,
        "审批模式：人工审批 (manual)",
        true,
        true,
        None::<&str>,
    )?;
    let mode_auto = CheckMenuItem::with_id(
        app,
        MENU_MODE_AUTO,
        "审批模式：全自动 (auto)",
        true,
        false,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let restart_daemon = MenuItem::with_id(
        app,
        MENU_RESTART_DAEMON,
        "重启本地 Daemon",
        true,
        None::<&str>,
    )?;
    let toggle_autostart = CheckMenuItem::with_id(
        app,
        MENU_TOGGLE_AUTOSTART,
        "开机自动启动",
        true,
        autostart_enabled,
        None::<&str>,
    )?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_app = MenuItem::with_id(app, MENU_QUIT, "彻底退出 AgentMesh", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_dashboard,
            &open_approvals,
            &sep1,
            &mode_manual,
            &mode_auto,
            &sep2,
            &restart_daemon,
            &toggle_autostart,
            &sep3,
            &quit_app,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("AgentMesh — AI Agent 编排监控中枢 · 人工审批模式")
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_and_focus_main_window(tray.app_handle(), None);
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let tray = builder.build(app)?;

    let controller = app.state::<TrayController>();
    if let Ok(mut guard) = controller.inner.lock() {
        *guard = Some(TrayItems {
            tray,
            open_approvals,
            mode_manual,
            mode_auto,
            toggle_autostart,
            current_mode: "manual".to_string(),
            pending_approvals: 0,
        });
    }

    Ok(())
}

fn handle_menu_event(app: &AppHandle<Wry>, menu_id: &str) {
    match menu_id {
        MENU_OPEN_DASHBOARD => {
            show_and_focus_main_window(app, None);
        }
        MENU_OPEN_APPROVALS => {
            show_and_focus_main_window(app, Some("tasks"));
            let _ = app.emit(EVENT_NAVIGATE, json!({ "tab": "tasks" }));
        }
        MENU_MODE_MANUAL | MENU_MODE_AUTO => {
            let target_mode = if menu_id == MENU_MODE_AUTO {
                "auto"
            } else {
                "manual"
            };
            let handle = app.clone();
            std::thread::spawn(move || {
                let daemon = handle.state::<DaemonManager>();
                let tray = handle.state::<TrayController>();
                match daemon.set_approval_mode(target_mode) {
                    Ok(confirmed) => {
                        tray.sync_state(Some(&confirmed), None);
                        let _ = handle.emit(
                            EVENT_APPROVAL_MODE_CHANGED,
                            json!({ "mode": confirmed }),
                        );
                    }
                    Err(_) => {
                        // Restore visual checkmark to last known mode
                        let status = daemon.get_status();
                        if let Some(mode) = status.approval_mode.as_deref() {
                            tray.sync_state(Some(mode), None);
                        }
                    }
                }
            });
        }
        MENU_RESTART_DAEMON => {
            let handle = app.clone();
            std::thread::spawn(move || {
                let resource_dir = handle.path().resource_dir().ok();
                let daemon = handle.state::<DaemonManager>();
                let tray = handle.state::<TrayController>();
                match daemon.restart(resource_dir.as_deref()) {
                    Ok(rt) => {
                        if let Some(mode) = rt.approval_mode.as_deref() {
                            tray.sync_state(Some(mode), None);
                        }
                        // Never place bearer tokens in event payloads; frontend re-fetches via IPC
                        let _ = handle.emit(
                            EVENT_DAEMON_RESTARTED,
                            json!({
                                "ok": true,
                                "baseUrl": rt.base_url,
                                "pid": rt.pid,
                                "managed": rt.managed,
                            }),
                        );
                    }
                    Err(err) => {
                        let _ = handle.emit(
                            EVENT_DAEMON_RESTARTED,
                            json!({
                                "ok": false,
                                "error": err,
                            }),
                        );
                    }
                }
            });
        }
        MENU_TOGGLE_AUTOSTART => {
            let autolaunch = app.autolaunch();
            let currently_enabled = autolaunch.is_enabled().unwrap_or(false);
            let res = if currently_enabled {
                autolaunch.disable()
            } else {
                autolaunch.enable()
            };
            let updated = if res.is_ok() {
                !currently_enabled
            } else {
                currently_enabled
            };
            app.state::<TrayController>().sync_autostart(updated);
            let _ = app.emit(EVENT_AUTOSTART_CHANGED, json!({ "enabled": updated }));
        }
        MENU_QUIT => {
            app.state::<AppLifecycle>().mark_quitting();
            app.state::<DaemonManager>().stop_managed_if_owned();
            app.exit(0);
        }
        _ => {}
    }
}
