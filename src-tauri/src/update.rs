use std::time::Duration;

use tauri::async_runtime::Mutex;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

static CHECKING: Mutex<()> = Mutex::const_new(());

/// Returns whether this is the latest version.
pub async fn check(app: &AppHandle, window: &WebviewWindow) -> tauri_plugin_updater::Result<bool> {
	let Ok(_checking) = CHECKING.try_lock() else {
		return Ok(false);
	};
	let name = &app.package_info().name;
	let Some(mut update) = app.updater_builder().timeout(Duration::from_secs(10)).build()?.check().await? else {
		return Ok(true);
	};
	let install = app
		.dialog()
		.message(format!("{name} {} is available.", update.version))
		.title(format!("{name} update"))
		.parent(window)
		.buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Later".into()))
		.blocking_show();
	if !install {
		return Ok(false);
	}
	// The installer shows its own progress, the download before it only this title.
	let title = window.title().unwrap_or_default();
	update.timeout = None;
	let mut downloaded = 0;
	let installed = update
		.download(
			|chunk, total| {
				downloaded += chunk as u64;
				let percent = total.map_or(0, |total| downloaded * 100 / total);
				let _ = window.set_title(&format!("{name} – downloading the update {percent} %"));
			},
			|| {},
		)
		.await
		.and_then(|bytes| {
			// The installer exits the process without RunEvent::Exit.
			crate::refresh::restore();
			update.install(bytes)
		});
	if installed.is_err() {
		let _ = window.set_title(&title);
		app.dialog().message("The update could not be installed. Try again later.").parent(window).blocking_show();
	}
	Ok(false)
}

#[tauri::command]
pub async fn check_update(app: AppHandle, window: WebviewWindow) -> Result<Option<String>, &'static str> {
	let latest = check(&app, &window).await.map_err(|_| "Could not check for updates.")?;
	Ok(latest.then(|| format!("{} {} is the latest version.", app.package_info().name, app.package_info().version)))
}

#[tauri::command]
pub fn open_release_notes() {
	crate::sign_in::open_in_browser("https://github.com/j3zich/grain-desktop/releases");
}
