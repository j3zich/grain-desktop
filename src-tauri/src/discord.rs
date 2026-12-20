use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Once, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use discord_rich_presence::activity::{Activity, ActivityType, Assets, StatusDisplayType, Timestamps};
use discord_rich_presence::{DiscordIpc, DiscordIpcClient};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::settings::load_settings;

const APP_ID: &str = "1584248137944539220";

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Media {
	details: String,
	details_url: Option<String>,
	state: Option<String>,
	state_url: Option<String>,
	/// Such as `tv/1396/season/1`.
	tmdb: Option<String>,
	paused: bool,
	position: f64,
	duration: f64,
}

/// The shim's Date.now() and what plays.
type Update = (u64, Option<Media>);

static UPDATES: OnceLock<Sender<Update>> = OnceLock::new();
static INVALID_KEY: Once = Once::new();

#[tauri::command]
pub fn discord_presence(app: AppHandle, time: u64, media: Option<Media>) {
	let updates = UPDATES.get_or_init(|| {
		let (sender, receiver) = mpsc::channel();
		thread::spawn(move || run(app, receiver));
		sender
	});
	let _ = updates.send((time, media));
}

/// One update at a time, in the order of `time`.
fn run(app: AppHandle, updates: Receiver<Update>) {
	let mut client = None;
	let mut poster = None;
	let mut last = 0;
	let mut sent: Option<Instant> = None;
	let mut shown: Option<Update> = None;
	let mut paused: Option<Instant> = None;
	loop {
		let mut update = match updates.recv_timeout(Duration::from_secs(60)) {
			Ok(update) => update,
			// Repeats what plays, in case Discord dropped an update.
			Err(RecvTimeoutError::Timeout) => match &shown {
				Some(shown) => shown.clone(),
				None => continue,
			},
			Err(RecvTimeoutError::Disconnected) => return,
		};
		// Merges a burst into one update; Discord shows at most 5 in 20 s.
		let since = sent.map_or(Duration::MAX, |sent| sent.elapsed());
		thread::sleep(Duration::from_secs(5).saturating_sub(since).max(Duration::from_secs(1)));
		for next in updates.try_iter() {
			if next.0 >= update.0 {
				update = next;
			}
		}
		if update.0 < last {
			continue;
		}
		last = update.0;
		paused = match &update.1 {
			Some(media) if media.paused => paused.or_else(|| Some(Instant::now())),
			_ => None,
		};
		// Hides a video paused for 5 minutes until it plays again.
		if paused.is_some_and(|paused| paused.elapsed() >= Duration::from_secs(300)) {
			update.1 = None;
		}
		show(&app, &mut client, &mut poster, update.clone());
		sent = Some(Instant::now());
		shown = update.1.is_some().then_some(update);
	}
}

fn show(app: &AppHandle, client: &mut Option<DiscordIpcClient>, poster: &mut Option<(String, String)>, (time, media): Update) {
	let Ok(settings) = load_settings(app) else {
		return;
	};
	let (Some(media), true) = (media, settings.discord) else {
		if let Some(mut client) = client.take() {
			let _ = client.close();
		}
		return;
	};
	let image = match &media.tmdb {
		Some(tmdb) if !settings.tmdb_key.is_empty() => find_poster(app, poster, tmdb, &settings.tmdb_key),
		_ => None,
	};
	let mut assets = Assets::new().large_image(image.as_deref().unwrap_or("grain"));
	if media.paused {
		assets = assets.small_image("paused");
	}
	let mut activity = Activity::new()
		.activity_type(ActivityType::Watching)
		.name("Silo")
		.status_display_type(StatusDisplayType::Details)
		.details(&media.details)
		.assets(assets);
	if let Some(url) = &media.details_url {
		activity = activity.details_url(url);
	}
	if let Some(state) = &media.state {
		activity = activity.state(state);
	}
	if let Some(url) = &media.state_url {
		activity = activity.state_url(url);
	}
	if !media.paused && media.duration > 0.0 {
		let start = time as f64 / 1000.0 - media.position;
		activity = activity.timestamps(Timestamps::new().start(start as i64).end((start + media.duration) as i64));
	}
	// Reconnects once after Discord restarts.
	for _ in 0..2 {
		if client.is_none() {
			let mut new = DiscordIpcClient::new(APP_ID);
			if new.connect().is_err() {
				return;
			}
			*client = Some(new);
		}
		let connected = client.as_mut().unwrap();
		// Reads Discord's answer, which the crate leaves in the pipe.
		if connected.set_activity(activity.clone()).and_then(|_| connected.recv()).is_ok() {
			return;
		}
		*client = None;
	}
}

fn find_poster(app: &AppHandle, cache: &mut Option<(String, String)>, tmdb: &str, key: &str) -> Option<String> {
	if let Some((cached, url)) = cache
		&& cached == tmdb
	{
		return Some(url.clone());
	}
	let url = tauri::async_runtime::block_on(async {
		if let Some(url) = fetch_poster(app, tmdb, key).await {
			return Some(url);
		}
		// A season without its own poster shows the series'.
		fetch_poster(app, tmdb.split_once("/season/")?.0, key).await
	})?;
	*cache = Some((tmdb.to_string(), url.clone()));
	Some(url)
}

async fn fetch_poster(app: &AppHandle, tmdb: &str, key: &str) -> Option<String> {
	let client = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().ok()?;
	let response = client.get(format!("https://api.themoviedb.org/3/{tmdb}?api_key={key}")).send().await.ok()?;
	if response.status() == reqwest::StatusCode::UNAUTHORIZED {
		INVALID_KEY.call_once(|| {
			let _ = app.emit_to("main", "tmdb-key-invalid", ());
		});
		return None;
	}
	let path = response.json::<Value>().await.ok()?["poster_path"].as_str()?.to_string();
	Some(format!("https://image.tmdb.org/t/p/w185{path}"))
}
