use std::io;

use tauri::{AppHandle, Url};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, w};

use crate::settings::load_settings;

// Silo's native sign-in always returns to the official apps' scheme, which the installer registers; a client cannot choose its own.
pub const SCHEME: &str = "org.siloserver.silo";

/// Silo's web sign-in start as the native one, which the shim opens in the system browser.
pub fn native_start(url: &Url) -> Option<Url> {
	let path = url.path();
	let base = path.strip_suffix("/start").or_else(|| path.strip_suffix("/init")).filter(|path| path.contains("/auth/oauth/"))?;
	let mut start = url.clone();
	start.set_path(&format!("{base}/native/start"));
	start.query_pairs_mut().clear().extend_pairs(url.query_pairs().filter(|(name, _)| name == "prompt"));
	Some(start)
}

#[tauri::command]
pub fn open_sign_in(app: AppHandle, url: Url) -> tauri::Result<()> {
	if load_settings(&app)?.server.map(|server| server.origin()) != Some(url.origin()) || !url.path().ends_with("/native/start") {
		return Err(io::Error::other(format!("{url} is not the configured server's sign-in")).into());
	}
	open_in_browser(url.as_str());
	Ok(())
}

pub fn open_in_browser(url: &str) {
	unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(url), None, None, SW_SHOWNORMAL) };
}
