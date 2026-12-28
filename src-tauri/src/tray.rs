use crate::AppState;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

pub(crate) fn setup_tray(app: &AppHandle, state: &Arc<AppState>) -> tauri::Result<()> {
    let host_checked = state.config.lock().unwrap().host_enabled;

    let show_i = MenuItem::with_id(app, "show", "打开 SyRemote", true, None::<&str>)?;
    let host_i = CheckMenuItem::with_id(
        app,
        "toggle_host",
        "允许其他设备控制本机 (Host)",
        true,
        host_checked,
        None::<&str>,
    )?;
    let refresh_i = MenuItem::with_id(app, "refresh", "刷新设备列表", true, None::<&str>)?;
    let update_i = MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "退出 SyRemote", true, None::<&str>)?;

    *state.tray_host_item.lock().unwrap() = Some(host_i.clone());

    let menu = Menu::with_items(
        app,
        &[
            &show_i,
            &PredefinedMenuItem::separator(app)?,
            &host_i,
            &refresh_i,
            &update_i,
            &PredefinedMenuItem::separator(app)?,
            &quit_i,
        ],
    )?;

    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .or_else(|_| Image::from_bytes(include_bytes!("../icons/icon.png")))?;

    TrayIconBuilder::with_id("syremote-tray")
        .icon(icon)
        .tooltip("SyRemote — 组网与远程桌面")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let state = app.state::<Arc<AppState>>().inner().clone();
            match event.id().as_ref() {
                "show" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
                "toggle_host" => {
                    let next = !state.config.lock().unwrap().host_enabled;
                    if next {
                        state.sync_tray_host_checked(false);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = app.emit("syremote:request-enable-host", ());
                    } else {
                        let app_clone = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = state.toggle_host_internal(&app_clone, false).await;
                        });
                    }
                }
                "refresh" => {
                    let _ = app.emit("syremote:trigger-refresh", ());
                }
                "check_update" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                    let _ = app.emit("syremote:trigger-update-check", ());
                }
                "quit" => {
                    state.is_quitting.store(true, Ordering::SeqCst);
                    state.cleanup_on_quit(app);
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    if win.is_visible().unwrap_or(false) {
                        let _ = win.hide();
                    } else {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
            }
        })
        .build(app)?;

    Ok(())
}
