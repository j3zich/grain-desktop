use std::error::Error;
use std::{fs, io};

use serde_json::{Value, json};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_libmpv::MpvExt;

use crate::refresh;
use crate::settings::{Settings, load_settings};

pub fn init(app: &AppHandle, window: &str, settings: &Settings) -> Result<(), Box<dyn Error>> {
	let mut options = json!({
		"vo": "gpu-next",
		"hwdec": "auto-safe",
		"target-colorspace-hint": "yes",
		"force-window": "yes",
		"keep-open": "yes",
		// Media keys reach only a playing <video>, which mpv replaces.
		"media-controls": "yes",
		// Silo reads the clock at loadedmetadata as the container's start time, as a browser reports it.
		"rebase-start-time": "no",
		// Silo draws the subtitles.
		"sid": "no",
		// Silo draws the controls, not mpv.
		"osd-level": "0",
	});
	for (name, value) in settings.mpv_options() {
		options[name] = value;
	}
	options["config"] = json!("yes");
	options["config-dir"] = json!(app.path().app_local_data_dir()?);
	// mpv's window stays black behind the transparent webview, so the window never shows the desktop through it.
	app.mpv().init(
		serde_json::from_value(json!({
			"initialOptions": options,
			"observedProperties": {
				"pause": "flag",
				"time-pos": "double",
				"duration": "double",
				"paused-for-cache": "flag",
				"demuxer-cache-time": "double",
				"eof-reached": "flag",
				"width": "int64",
				"height": "int64",
				"volume": "double",
				"mute": "flag",
				"speed": "double",
				"frame-drop-count": "int64",
			},
		}))?,
		window,
	)?;
	Ok(())
}

// The server's page drives mpv only through these, not through the plugin's own commands, which take any command or option, `run` included.
#[tauri::command]
pub fn mpv_load(app: AppHandle, url: Url, aid: Option<u32>) -> tauri_plugin_libmpv::Result<()> {
	if load_settings(&app)?.server.map(|server| server.origin()) != Some(url.origin()) {
		return Err(io::Error::other(format!("{url} is not on the configured server")).into());
	}
	let aid = aid.map_or("auto".to_string(), |aid| aid.to_string());
	app.mpv().command("loadfile", &vec![json!(url), json!("replace"), json!("-1"), json!(format!("aid={aid}"))], "main")
}

/// Picture for Windows' media controls, which show a JPEG, not Silo's WebP.
#[tauri::command]
pub fn mpv_thumbnail(app: AppHandle, jpeg: Vec<u8>) -> tauri_plugin_libmpv::Result<()> {
	let file = app.path().temp_dir()?.join("grain-thumbnail.jpg");
	fs::write(&file, jpeg)?;
	app.mpv().command("video-add", &vec![json!(file), json!("auto")], "main")
}

#[tauri::command]
pub fn mpv_seek(app: AppHandle, time: f64) -> tauri_plugin_libmpv::Result<()> {
	app.mpv().command("seek", &vec![json!(time), json!("absolute")], "main")
}

#[tauri::command]
pub fn mpv_stop(app: AppHandle) -> tauri_plugin_libmpv::Result<()> {
	app.mpv().command("stop", &vec![], "main")
}

#[tauri::command]
pub fn mpv_set(app: AppHandle, name: String, value: Value) -> tauri_plugin_libmpv::Result<()> {
	if !["pause", "volume", "mute", "speed", "aid", "panscan", "force-media-title"].contains(&name.as_str()) {
		return Err(io::Error::other(format!("{name} is not settable")).into());
	}
	app.mpv().set_property(&name, &value, "main")
}

#[tauri::command]
pub fn mpv_get(app: AppHandle, name: String) -> tauri_plugin_libmpv::Result<Value> {
	if !["time-pos", "container-fps"].contains(&name.as_str()) {
		return Err(io::Error::other(format!("{name} is not readable")).into());
	}
	app.mpv().get_property(name, "double".to_string(), "main")
}

#[tauri::command]
pub async fn match_refresh_rate(app: AppHandle, fps: Option<f64>) -> tauri::Result<()> {
	let Some(fps) = fps else {
		refresh::restore();
		return sync_to_display(&app, None);
	};
	if !load_settings(&app)?.match_refresh_rate {
		return Ok(());
	}
	let window = app.get_webview_window("main").unwrap();
	let rate = refresh::switch(window.hwnd()?, fps).map_err(|e| tauri::Error::Anyhow(e.into()))?;
	if rate.is_none() {
		refresh::restore();
	}
	sync_to_display(&app, rate)
}

/// mpv bends playback speed to the display only at a rate matched to the video, not at any rate, where it drops frames; and it reads the
/// rate when its window is created, not when the mode changes.
fn sync_to_display(app: &AppHandle, rate: Option<f64>) -> tauri::Result<()> {
	let video_sync = if rate.is_some() { "display-resample" } else { "audio" };
	for (name, value) in [("display-fps-override", json!(rate.unwrap_or(0.0))), ("video-sync", json!(video_sync))] {
		app.mpv().set_property(name, &value, "main").map_err(|e| tauri::Error::Anyhow(e.into()))?;
	}
	Ok(())
}
