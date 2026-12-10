use std::time::Duration;

use tauri::async_runtime::Mutex;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

static CHECKING: Mutex<()> = Mutex::const_new(());

pub async fn check(app: &AppHandle, window: &WebviewWindow, manual: bool) -> tauri_plugin_updater::Result<()> {
	let Ok(_checking) = CHECKING.try_lock() else {
		return Ok(());
	};
	let name = &app.package_info().name;
	let Some(mut update) = app.updater_builder().timeout(Duration::from_secs(10)).build()?.check().await? else {
		if manual {
			app.dialog().message(format!("{name} {} is the latest version.", app.package_info().version)).parent(window).blocking_show();
		}
		return Ok(());
	};
	let install = app
		.dialog()
		.message(format!("{name} {} is available.", update.version))
		.title(format!("{name} update"))
		.parent(window)
		.buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Later".into()))
		.blocking_show();
	if !install {
		return Ok(());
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
	Ok(())
}

#[tauri::command]
pub async fn check_update(app: AppHandle, window: WebviewWindow) -> Result<(), &'static str> {
	check(&app, &window, true).await.map_err(|_| "Could not check for updates.")
}
