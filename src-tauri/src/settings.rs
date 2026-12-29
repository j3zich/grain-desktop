use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_libmpv::MpvExt;

#[derive(Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
	pub server: Option<Url>,
	pub match_refresh_rate: bool,
	passthrough: Vec<String>,
	exclusive_audio: bool,
	audio_channels: String,
	pub check_updates: bool,
	pub discord: bool,
	pub tmdb_key: String,
}

impl Default for Settings {
	fn default() -> Self {
		Self {
			server: None,
			match_refresh_rate: false,
			passthrough: Vec::new(),
			exclusive_audio: false,
			audio_channels: String::new(),
			check_updates: true,
			discord: false,
			tmdb_key: String::new(),
		}
	}
}

impl Settings {
	pub fn is_server(&self, url: &Url) -> bool {
		self.server.as_ref().is_some_and(|server| server.origin() == url.origin())
	}

	pub fn mpv_options(&self) -> [(&'static str, Value); 3] {
		[
			("audio-spdif", json!(self.passthrough.join(","))),
			("audio-exclusive", json!(self.exclusive_audio)),
			("audio-channels", json!(if self.audio_channels.is_empty() { "auto-safe" } else { self.audio_channels.as_str() })),
		]
	}
}

fn settings_file(app: &AppHandle) -> tauri::Result<PathBuf> {
	Ok(app.path().app_local_data_dir()?.join("settings.json"))
}

pub fn load_settings(app: &AppHandle) -> tauri::Result<Settings> {
	let Ok(text) = fs::read_to_string(settings_file(app)?) else {
		return Ok(Settings::default());
	};
	Ok(serde_json::from_str(&text).unwrap_or_default())
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> tauri::Result<Settings> {
	load_settings(&app)
}

#[tauri::command]
pub fn save_settings(app: AppHandle, window: WebviewWindow, settings: Settings) -> tauri::Result<()> {
	let previous = load_settings(&app)?;
	let file = settings_file(&app)?;
	fs::create_dir_all(file.parent().unwrap())?;
	fs::write(&file, serde_json::to_string_pretty(&settings)?)?;
	for (name, value) in settings.mpv_options() {
		app.mpv().set_property(name, &value, "main").map_err(|e| tauri::Error::Anyhow(e.into()))?;
	}
	if previous.discord != settings.discord {
		app.emit_to("main", "discord-changed", ())?;
	}
	let main = app.get_webview_window("main").unwrap();
	if let Some(server) = settings.server.filter(|server| window.label() == "main" || previous.server.as_ref() != Some(server)) {
		crate::allow_server(&main, &server)?;
		main.navigate(server)?;
	}
	if window.label() == "settings" {
		window.close()?;
	}
	Ok(())
}

#[tauri::command]
pub async fn open_settings(app: AppHandle) -> tauri::Result<()> {
	if let Some(window) = app.get_webview_window("settings") {
		window.unminimize()?;
		return window.set_focus();
	}
	let (width, height) = (440.0, 440.0);
	let mut builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::default())
		.title(format!("Settings – {} {}", app.package_info().name, app.package_info().version))
		.inner_size(width, height)
		.resizable(false)
		.maximizable(false);
	if let Some(main) = app.get_webview_window("main") {
		let scale = main.scale_factor()?;
		let position = main.outer_position()?.to_logical::<f64>(scale);
		let size = main.outer_size()?.to_logical::<f64>(scale);
		builder = builder.position(position.x + (size.width - width) / 2.0, position.y + (size.height - height) / 2.0).parent(&main)?;
	}
	// WebView2 refuses a second window whose browser arguments differ from the main window's.
	if let Some(args) = &app.config().app.windows[0].additional_browser_args {
		builder = builder.additional_browser_args(args);
	}
	builder.build()?;
	Ok(())
}
