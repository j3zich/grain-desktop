mod discord;
mod mpv;
mod refresh;
mod settings;
mod sign_in;
mod update;

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use tauri::ipc::CapabilityBuilder;
use tauri::{Emitter, Listener, Manager, RunEvent, Url, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent};
use tauri_plugin_window_state::StateFlags;
use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
use windows::core::HSTRING;

static CLOSING: AtomicBool = AtomicBool::new(false);
static REOPEN: AtomicBool = AtomicBool::new(false);

fn allow_server(window: &WebviewWindow, url: &Url) -> tauri::Result<()> {
	window.add_capability(
		CapabilityBuilder::new("server")
			.remote(format!("{}/*", url.origin().ascii_serialization()))
			.window(window.label())
			.permission("core:event:default")
			.permission("allow-mpv-get")
			.permission("libmpv:allow-set-video-margin-ratio")
			.permission("allow-mpv-load")
			.permission("allow-mpv-thumbnail")
			.permission("allow-mpv-seek")
			.permission("allow-mpv-stop")
			.permission("allow-mpv-set")
			.permission("allow-open-settings")
			.permission("allow-match-refresh-rate")
			.permission("allow-discord-presence")
			.permission("allow-open-sign-in"),
	)
}

fn finish_closing(window: &Window) {
	if REOPEN.load(Ordering::Relaxed) {
		window.app_handle().request_restart();
		return;
	}
	let _ = window.destroy();
}

pub fn run() {
	tauri::Builder::default()
		.plugin(tauri_plugin_single_instance::init(|app, args, _| {
			// The hidden window is about to close, so Grain starts again after it.
			if CLOSING.load(Ordering::Relaxed) {
				REOPEN.store(true, Ordering::Relaxed);
				return;
			}
			let window = app.get_webview_window("main").unwrap();
			if let Some(url) = args.iter().find(|arg| arg.starts_with(&format!("{}:", sign_in::SCHEME))) {
				let _ = window.emit("signed-in", url);
			}
			let _ = window.show();
			let _ = window.unminimize();
			let _ = window.set_focus();
		}))
		.plugin(tauri_plugin_libmpv::init())
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_updater::Builder::new().build())
		.plugin(
			tauri_plugin_window_state::Builder::new()
				.with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
				.with_denylist(&["settings"])
				.build(),
		)
		.on_window_event(|window, event| {
			let WindowEvent::CloseRequested { api, .. } = event else {
				return;
			};
			// The window state plugin would store the fullscreen size as the window's own.
			if window.is_fullscreen().unwrap_or(false) {
				api.prevent_close();
				let _ = window.set_fullscreen(false);
				let _ = window.close();
				return;
			}
			// The shim lets Silo stop the playback first, which the closing page would not get in time.
			if window.label() != "main" {
				return;
			}
			api.prevent_close();
			let _ = window.hide();
			CLOSING.store(true, Ordering::Relaxed);
			let (closable, fallback) = (window.clone(), window.clone());
			window.once_any("closable", move |_| {
				finish_closing(&closable);
			});
			let _ = window.emit_to("main", "close-requested", ());
			thread::spawn(move || {
				thread::sleep(Duration::from_secs(6));
				finish_closing(&fallback);
			});
		})
		.invoke_handler(tauri::generate_handler![
			mpv::mpv_load,
			mpv::mpv_thumbnail,
			mpv::mpv_seek,
			mpv::mpv_stop,
			mpv::mpv_set,
			mpv::mpv_get,
			settings::get_settings,
			settings::save_settings,
			settings::open_settings,
			mpv::match_refresh_rate,
			discord::discord_presence,
			sign_in::open_sign_in,
			update::check_update,
			update::open_release_notes
		])
		.setup(|app| {
			// The app's name in Windows' media controls.
			unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(&app.config().identifier)) }?;
			let settings = settings::load_settings(app.handle())?;
			let handle = app.handle().clone();
			let window = WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?
				.title(&app.package_info().name)
				.initialization_script(include_str!("shim.js").replace("GRAIN_VERSION", &app.package_info().version.to_string()))
				.on_navigation(move |url| {
					let Some(start) = sign_in::native_start(url) else {
						return true;
					};
					let _ = handle.emit_to("main", "sign-in", start);
					false
				})
				.visible(false)
				.build()?;
			mpv::init(app.handle(), window.label(), &settings)?;
			window.show()?;
			// main.js opens the server, so the splash covers the wait.
			if let Some(server) = &settings.server {
				allow_server(&window, server)?;
			}
			if settings.check_updates {
				let app = app.handle().clone();
				tauri::async_runtime::spawn(async move {
					let _ = update::check(&app, &window).await;
				});
			}
			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building tauri application")
		.run(|_, event| {
			if let RunEvent::Exit = event {
				refresh::restore();
			}
		});
}
