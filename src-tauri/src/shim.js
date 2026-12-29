(() => {
	localStorage.setItem("silo-player-browser-decoding", "false");

	const containers = ["mkv", "mp4", "webm", "avi", "ts", "m2ts", "wmv", "flv", "ogg", "mp3", "flac"];
	const videoCodecs = ["h264", "hevc", "av1", "vp9", "vp8", "mpeg2video", "mpeg4", "vc1"];
	const audioCodecs = [
		"aac", "mp3", "mp2", "opus", "vorbis", "flac", "alac", "ac3", "eac3", "dts", "truehd", "mlp",
		"pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be", "pcm_s32le", "pcm_s32be", "pcm_f32le", "pcm_f64le",
	];
	const hdr = { hdr10: true, hdr10_plus: true, hlg: true, dolby_vision_profiles: [4, 5, 7, 8, 9, 10] };
	const planning = /^\/api\/v2\/playback\/(start|[^/]+\/replan)$/;
	const watch = /^\/api\/v2\/watch\/[^/]+$/;
	const stream = /^(\/api\/v2\/stream\/[^/]+|.*\/stream\/(direct|remux)\/.+)$/;
	const playback = /^\/api\/v2\/playback\/[^/]+$/;
	const liveStart = /^\/api\/v2\/tv\/channels\/[^/]+\/session$/;

	// mpv plays the untouched original and manages the dynamic range itself, so plan requests declare mpv, not what the browser probes.
	function declareMpv(body) {
		const request = JSON.parse(body);
		const { original_http: original, progressive } = request.client_playback_context?.deliveries ?? {};
		if (!request.client_capabilities || !original) {
			return body;
		}
		Object.assign(request.client_capabilities, {
			containers,
			codecs_video: videoCodecs,
			codecs_video_hardware: videoCodecs,
			codecs_audio: audioCodecs,
			hdr: true,
			hdr_details: hdr,
		});
		request.client_playback_context.output = { ...request.client_playback_context.output, hdr_details: hdr };
		// Silo sends a dual-layer Dolby Vision file untouched only to a client that plays its HDR10 layer itself.
		request.client_features = [...(request.client_features ?? []), "client_video_transformations_v1"];
		Object.assign(original, {
			enabled: true,
			supported_on_device: true,
			containers,
			video_codecs: videoCodecs,
			audio_decode_codecs: audioCodecs,
			hdr_details: hdr,
			transformations: [{ name: "client_dv7_to_hdr10", executor: "client", recipe_version: "1", validated_claims: [] }],
			validated_claims: ["client_selected_audio_track_v1"],
		});
		if (progressive) {
			progressive.hdr_details = hdr;
			// A remux is an MP4, which cannot hold MLP.
			progressive.audio_decode_codecs = audioCodecs.filter((codec) => codec !== "mlp");
		}
		return JSON.stringify(request);
	}

	// Title and picture for Windows' media controls and Discord.
	const items = new Map();
	let item = {};
	function remember(detail, headers) {
		// Silo leaves out season_number 0, the specials; an extra has no episode_number either.
		const season = detail.season_number ?? 0;
		const numbered = detail.episode_number;
		const media = {
			title: detail.series_title ? `${detail.series_title} – ${detail.title}` : detail.title,
			thumbnail: detail.poster_url,
			discord: detail.series_title
				? { details: detail.series_title, state: numbered ? `S${season}:E${detail.episode_number} • ${detail.title}` : detail.title }
				: { details: detail.title },
		};
		const variants = (detail.playback_variants ?? []).flatMap((variant) => variant.parts.flatMap((part) => part.versions));
		for (const version of [...(detail.versions ?? []), ...variants]) {
			items.set(Number(version.file_id), media);
		}
		fetch(`/api/v2/catalog/items/${encodeURIComponent(detail.series_id ?? detail.content_id)}?poster_width=300`, { headers })
			.then((r) => r.json())
			.then((catalog) => {
				// An episode's poster_url is a still, not the series poster.
				if (detail.series_id) {
					media.thumbnail = catalog.poster_url ?? media.thumbnail;
				} else if (catalog.genres.length) {
					media.discord.state = catalog.genres.slice(0, 3).join(" • ");
				}
				if (catalog.tmdb_id) {
					const tmdb = `${detail.series_id ? "tv" : "movie"}/${catalog.tmdb_id}`;
					const detailsUrl = `https://www.themoviedb.org/${tmdb}`;
					Object.assign(media.discord, { tmdb: detail.series_id && numbered ? `${tmdb}/season/${season}` : tmdb, detailsUrl });
					// TMDB often numbers the specials differently.
					if (detail.series_id && numbered && season) {
						media.discord.stateUrl = `${detailsUrl}/season/${season}/episode/${detail.episode_number}`;
					}
				}
				if (item === media) {
					presence();
				}
			}, () => {});
	}

	async function thumbnail(url) {
		const image = new Image();
		image.src = url;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = Math.min(300, image.naturalWidth);
		canvas.height = Math.round(image.naturalHeight * canvas.width / image.naturalWidth);
		canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
		const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
		await invoke("mpv_thumbnail", { jpeg: Array.from(new Uint8Array(await jpeg.arrayBuffer())) });
	}

	// Silo Live: what each channel plays, and the live channel being watched.
	const channels = new Map();
	let live = null;
	const watchingLive = () => live && location.pathname.startsWith("/live/watch");

	let audioOrdinal = null;
	let session = null;
	let delivery = null;
	let fileId = null;
	// mpv's duration can be just the part read so far, so the length and the start come from the plan.
	let mediaDuration = 0;
	let mediaOffset = 0;
	let noticeShown = null;
	const grain = { "X-Silo-Device-Name": "Grain on Windows", "X-Silo-Client": "Grain", "X-Silo-Client-Version": "GRAIN_VERSION" };
	const fetch = window.fetch;
	window.fetch = function (input, init) {
		const url = new URL(input instanceof Request ? input.url : input, location.href);
		const headers = new Headers(init?.headers);
		const client = Object.entries(grain).filter(([name]) => headers.has(name));
		if (client.length) {
			client.forEach(([name, value]) => headers.set(name, value));
			init = { ...init, headers };
		}
		if (watch.test(url.pathname)) {
			const response = fetch.call(this, input, init);
			response.then((r) => r.clone().json()).then((detail) => remember(detail, init?.headers), () => {});
			return response;
		}
		if (url.pathname === "/api/v2/tv/on-now" && url.searchParams.has("channel_id")) {
			const response = fetch.call(this, input, init);
			response.then((r) => r.clone().json()).then((r) => {
				channels.set(url.searchParams.get("channel_id"), r.items?.[0]);
				presence();
			}, () => {});
			return response;
		}
		if (init?.method === "POST" && liveStart.test(url.pathname)) {
			const response = fetch.call(this, input, init);
			response.then((r) => r.clone().json()).then((r) => {
				live = r.id ? { session: r.id, channel: r.channel_id } : null;
				presence();
			}, () => {});
			return response;
		}
		if (init?.method === "DELETE" && live && url.pathname === `/api/v2/tv/sessions/${live.session}`) {
			live = null;
			presence();
			const response = fetch.call(this, input, init);
			response.finally(() => window.__TAURI__.event.emit("closable")).catch(() => {});
			return response;
		}
		if (init?.method === "DELETE" && playback.test(url.pathname)) {
			if (url.pathname.endsWith(`/${session}`)) {
				session = null;
			}
			const response = fetch.call(this, input, init);
			response.finally(() => window.__TAURI__.event.emit("closable")).catch(() => {});
			return response;
		}
		if (url.pathname.endsWith("/api/v2/auth/oauth/complete") && typeof init?.body === "string") {
			const signIn = sessionStorage.getItem("grain-sign-in");
			sessionStorage.removeItem("grain-sign-in");
			if (!signIn) {
				return fetch.call(this, input, init);
			}
			const response = fetch.call(this, input, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), code_verifier: JSON.parse(signIn).verifier }) });
			response.then((r) => r.ok || signInFailed(), signInFailed);
			return response;
		}
		if (!planning.test(url.pathname) || typeof init?.body !== "string") {
			return fetch.call(this, input, init);
		}
		// The start sends file_id as a string, not the number StartRequestV3 in Silo's protocol-v3.ts declares.
		item = items.get(Number(JSON.parse(init.body).file_id)) ?? item;
		const response = fetch.call(this, input, { ...init, body: declareMpv(init.body) });
		response.then((r) => r.clone().json()).then((r) => {
			// Silo plays on when the server refuses a change.
			if (!r.playback_plan) {
				return;
			}
			audioOrdinal = r.playback_plan.selected_tracks?.audio?.index ?? null;
			session = r.session_id ?? null;
			delivery = r.playback_plan.delivery ?? null;
			fileId = r.playback_plan.effective_media_file_id ?? null;
			mediaDuration = r.playback_plan.source?.duration_seconds ?? 0;
			mediaOffset = r.playback_plan.timeline?.timeline_offset_seconds ?? 0;
			noticeShown = null;
		}, () => {});
		return response;
	};

	const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
	const setProperty = (name, value) => invoke("mpv_set", { name, value });
	let listening = null;

	class Track extends EventTarget {
		mode = "disabled";
		list = [];
		active = [];

		constructor(kind, label, language) {
			super();
			Object.assign(this, { kind, label, language });
		}

		get cues() {
			return this.mode === "disabled" ? null : this.list;
		}

		// Computed from the clock, not kept from the last tick: Silo reads it itself while paused, when no tick comes.
		get activeCues() {
			return this.mode === "disabled" ? null : this.list.filter((cue) => cue.startTime <= state.time && state.time < cue.endTime);
		}

		addCue(cue) {
			this.list.push(cue);
		}

		removeCue(cue) {
			this.list = this.list.filter((c) => c !== cue);
		}

		update() {
			const next = this.activeCues ?? [];
			if (next.length === this.active.length && next.every((cue, i) => cue === this.active[i])) {
				return;
			}
			this.active = next;
			this.dispatchEvent(new Event("cuechange"));
		}
	}

	const ranges = (start, end) => ({ length: end > start ? 1 : 0, start: () => start, end: () => end });

	let video = null;
	let tracks = [];
	let backgrounds = [];
	// The browser paints the fullscreen element's backdrop and a selected video over mpv.
	const backdrop = document.createElement("style");
	backdrop.textContent = "::backdrop { background: transparent !important; } video { user-select: none !important; }";
	let lastTick = 0;
	let frames = 0;
	const state = { volume: 1, muted: false, speed: 1, dropped: 0 };

	const fire = (...types) => types.forEach((type) => video?.dispatchEvent(new Event(type)));

	// mpv draws over the whole window; the margins keep its picture inside the element, which Silo shrinks for the post-roll screen.
	let margins = "";
	function fit() {
		const rect = video.getBoundingClientRect();
		const ratio = (value) => Math.min(1, Math.max(0, value));
		const next = {
			left: ratio(rect.left / innerWidth),
			top: ratio(rect.top / innerHeight),
			right: ratio(1 - rect.right / innerWidth),
			bottom: ratio(1 - rect.bottom / innerHeight),
		};
		if (JSON.stringify(next) !== margins) {
			margins = JSON.stringify(next);
			invoke("plugin:libmpv|set_video_margin_ratio", { ratio: next, windowLabel: "main" });
		}
		uncover(rect);
		round();
		cover();
	}

	// Silo's "Fill screen" sets object-fit, which mpv ignores.
	let covered = null;
	function cover() {
		const next = getComputedStyle(video).objectFit === "cover";
		if (next === covered) {
			return;
		}
		covered = next;
		setProperty("panscan", next ? 1 : 0);
	}

	// mpv's picture is square under a rounded element, so an outline in mpv's black covers its corners where the browser would clip a <video>.
	let rounded = null;
	function round() {
		let el = video;
		while (el && !parseFloat(getComputedStyle(el).borderTopLeftRadius)) {
			el = el.parentElement;
		}
		if (rounded?.[0] === el) {
			return;
		}
		unround();
		if (!el) {
			return;
		}
		rounded = [el, el.style.getPropertyValue("outline"), el.style.getPropertyPriority("outline")];
		el.style.setProperty("outline", `${getComputedStyle(el).borderTopLeftRadius} solid black`, "important");
	}

	function unround() {
		if (!rounded) {
			return;
		}
		const [el, value, priority] = rounded;
		el.style.setProperty("outline", value, priority);
		rounded = null;
	}

	// mpv shows only where nothing paints, so layers under the element (the post-roll backdrop) are hidden, not those above it.
	let hidden = [];
	function uncover(rect) {
		const stack = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
		const at = stack.indexOf(video);
		if (at < 0) {
			return;
		}
		for (const el of stack.slice(at + 1)) {
			const style = getComputedStyle(el);
			const paints = style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.backgroundImage !== "none" || el instanceof HTMLImageElement || el instanceof HTMLCanvasElement;
			if (!paints || el.contains(video) || hidden.some(([h]) => h === el)) {
				continue;
			}
			hidden.push([el, el.style.getPropertyValue("visibility"), el.style.getPropertyPriority("visibility")]);
			el.style.setProperty("visibility", "hidden", "important");
		}
	}

	let frame = 0;
	const refit = () => {
		frame ||= requestAnimationFrame(() => {
			frame = 0;
			if (video) {
				fit();
			}
		});
	};
	const resized = new ResizeObserver(refit);
	const mutated = new MutationObserver(refit);

	let seeks = 0;
	function seek(time) {
		if (!state.loaded) {
			Object.assign(state, { time, start: time });
			return;
		}
		Object.assign(state, { time, start: 0, seeking: true, started: false, ended: false });
		fire("seeking", "timeupdate");
		invoke("mpv_seek", { time });
		// mpv reports the start of a seek at once, and nothing when it refuses one.
		const current = ++seeks;
		setTimeout(() => current === seeks && !state.started && settle(), 1000);
	}

	async function settle() {
		const current = seeks;
		const time = await invoke("mpv_get", { name: "time-pos" }).catch(() => null);
		if (current !== seeks || !state.seeking) {
			return;
		}
		Object.assign(state, { time: time ?? state.time, seeking: false });
		tracks.forEach((track) => track.update());
		fire("seeked", "timeupdate", "canplay");
		if (!state.paused) {
			fire("playing");
		}
		presence();
	}

	// A seek made before the file loads repeats until mpv has cached enough to start it.
	function seekToStart() {
		if (state.loaded && state.start && (delivery === "original_http" || state.cached >= state.start)) {
			invoke("mpv_seek", { time: state.start });
		}
	}

	const facade = {
		src: {
			get: () => state.src,
			set: (src) => {
				const element = video;
				stop();
				element.src = src;
			},
		},
		currentSrc: { get: () => state.src },
		currentTime: { get: () => state.time, set: seek },
		duration: { get: () => state.duration },
		paused: { get: () => state.paused },
		ended: { get: () => state.ended },
		seeking: { get: () => state.seeking },
		readyState: { get: () => (!state.loaded ? 0 : state.seeking || state.buffering ? 2 : 4) },
		networkState: { get: () => (state.loaded ? 1 : 2) },
		buffered: { get: () => ranges(state.time, Math.max(state.time, state.cached)) },
		// mpv seeks in a remux only within its cache; Silo asks the server instead.
		seekable: { get: () => ranges(0, delivery === "original_http" ? state.duration || 0 : 0) },
		volume: { get: () => state.volume, set: (volume) => setProperty("volume", (state.volume = volume) * 100) },
		muted: { get: () => state.muted, set: (muted) => setProperty("mute", (state.muted = muted)) },
		playbackRate: { get: () => state.speed, set: (speed) => setProperty("speed", speed) },
		videoWidth: { get: () => state.width },
		videoHeight: { get: () => state.height },
		error: { get: () => state.error },
		play: {
			value: () => {
				if (state.ended) {
					seek(0);
				}
				setProperty("pause", false);
				return Promise.resolve();
			},
		},
		pause: { value: () => void setProperty("pause", true) },
		load: { value: stop },
		addTextTrack: {
			value: (kind, label = "", language = "") => {
				const track = new Track(kind, label, language);
				tracks.push(track);
				return track;
			},
		},
		requestVideoFrameCallback: {
			value: (callback) => requestAnimationFrame((now) => callback(now, {
				mediaTime: state.time,
				presentationTime: now,
				expectedDisplayTime: now,
				width: state.width,
				height: state.height,
				presentedFrames: ++frames,
			})),
		},
		cancelVideoFrameCallback: { value: (id) => cancelAnimationFrame(id) },
		getVideoPlaybackQuality: { value: () => ({ droppedVideoFrames: state.dropped, totalVideoFrames: frames, creationTime: performance.now() }) },
		requestPictureInPicture: { value: () => Promise.reject(new DOMException("Picture-in-picture is unavailable.", "NotSupportedError")) },
	};

	function attach(element) {
		video = element;
		Object.assign(state, { volume: element.volume, muted: element.muted });
		for (const [name, descriptor] of Object.entries(facade)) {
			Object.defineProperty(element, name, "value" in descriptor ? { configurable: true, writable: true, ...descriptor } : { configurable: true, ...descriptor });
		}
		for (let el = element; el; el = el.parentElement) {
			backgrounds.push([el, el.style.getPropertyValue("background"), el.style.getPropertyPriority("background")]);
			el.style.setProperty("background", "transparent", "important");
		}
		document.head.append(backdrop);
		resized.observe(element);
		mutated.observe(document.body, { childList: true, subtree: true });
		mutated.observe(element, { attributes: true, attributeFilter: ["class"] });
		addEventListener("resize", refit);
	}

	function detach() {
		for (const name of Object.keys(facade)) {
			delete video[name];
		}
		Object.assign(video, { volume: state.volume, muted: state.muted });
		for (const [el, value, priority] of backgrounds) {
			el.style.setProperty("background", value, priority);
		}
		Object.assign(state, { src: "", loaded: false });
		backgrounds = [];
		backdrop.remove();
		resized.disconnect();
		mutated.disconnect();
		removeEventListener("resize", refit);
		margins = "";
		covered = null;
		invoke("plugin:libmpv|set_video_margin_ratio", { ratio: { left: 0, top: 0, right: 0, bottom: 0 }, windowLabel: "main" });
		for (const [el, value, priority] of hidden) {
			el.style.setProperty("visibility", value, priority);
		}
		hidden = [];
		unround();
		tracks = [];
		video = null;
		presence();
	}

	// Silo can set src several times in a row; only the last load reaches mpv, and none after a stop.
	let loads = 0;
	async function load(element, src) {
		const current = ++loads;
		if (video !== element) {
			if (video) {
				stop();
			}
			attach(element);
		}
		const { href, pathname: path } = new URL(src, location.href);
		// The path names only the session, which can move to a remux or to another version of the video.
		const original = delivery === "original_http" ? fileId : null;
		const reused = original !== null && kept?.path === path && kept.original === original ? kept : null;
		kept = null;
		Object.assign(state, {
			src: href,
			path,
			original,
			loaded: false,
			time: 0,
			start: 0,
			duration: NaN,
			paused: true,
			seeking: false,
			buffering: false,
			cached: 0,
			ended: false,
			width: 0,
			height: 0,
			error: null,
		});
		fire("emptied", "loadstart");
		listening ??= window.__TAURI__.event.listen("mpv-event-main", ({ payload }) => onEvent(payload));
		await listening;
		await setProperty("pause", true);
		await setProperty("volume", state.volume * 100);
		await setProperty("mute", state.muted);
		await setProperty("force-media-title", item.title ?? "");
		if (current !== loads || video !== element) {
			return;
		}
		const aid = audioOrdinal === null ? null : audioOrdinal + 1;
		if (reused) {
			// mpv refuses a number for aid, which the plugin passes as a double.
			await setProperty("aid", String(aid ?? "auto"));
			if (current !== loads || video !== element) {
				return;
			}
			const { origin, duration, width, height } = reused;
			Object.assign(state, { duration, width, height });
			opened(origin);
			return;
		}
		await invoke("mpv_load", { url: state.src, aid });
	}

	function opened(time) {
		Object.assign(state, { time, origin: time, loaded: true });
		fire("durationchange", "loadedmetadata", "resize", "loadeddata", "canplay", "canplaythrough");
		seekToStart();
		matchRefreshRate();
		presence();
	}

	// Discord rejects a text outside 2 to 128 UTF-16 units.
	const presenceText = (text) => text?.slice(0, 128).toWellFormed().padEnd(2);

	function presence() {
		const media = video && state.loaded && !state.ended && item.discord
			? {
				...item.discord,
				details: presenceText(item.discord.details),
				state: presenceText(item.discord.state),
				paused: state.paused,
				position: (state.time + mediaOffset - (delivery === "original_http" ? state.origin : 0)) / state.speed,
				duration: mediaDuration / state.speed,
			}
			: livePresence();
		invoke("discord_presence", { time: Date.now(), media });
	}

	function livePresence() {
		const { channel, now, upcoming = [] } = (watchingLive() && channels.get(live.channel)) || {};
		// Silo removes the video when the channel stops.
		if (!channel || !document.querySelector("video")) {
			return null;
		}
		const paused = ![...document.querySelectorAll("video")].some((v) => !v.paused);
		const program = [now, ...upcoming].map((slot) => slot?.program)
			.find((p) => p && Date.parse(p.start_at) <= Date.now() && Date.now() < Date.parse(p.end_at));
		if (!program || program.listing === "none") {
			return { details: presenceText(channel.name), paused, position: 0, duration: 0 };
		}
		const episode = program.season_number && program.episode_number && `S${program.season_number}:E${program.episode_number}`;
		return {
			details: presenceText(program.title),
			state: presenceText([channel.name, episode, program.subtitle].filter(Boolean).join(" • ")),
			paused,
			position: (Date.now() - Date.parse(program.start_at)) / 1000,
			duration: (Date.parse(program.end_at) - Date.parse(program.start_at)) / 1000,
		};
	}
	["play", "pause"].forEach((type) => addEventListener(type, () => live && presence(), true));
	// The next program starts without a request from Silo.
	setInterval(() => live && presence(), 60000);

	// A replan sets the new src in the same task, so mpv stops a task later; the same file then only switches the audio track.
	let kept = null;
	function stop() {
		if (!video) {
			return;
		}
		if (state.original !== null && state.loaded && !state.error) {
			kept = { ...state };
			setTimeout(release);
		} else {
			invoke("mpv_stop");
		}
		detach();
	}

	function release() {
		if (kept) {
			kept = null;
			invoke("mpv_stop");
		}
	}

	async function onEvent(event) {
		if (!video) {
			return;
		}
		if (event.event === "file-loaded") {
			if (item.thumbnail) {
				thumbnail(item.thumbnail).catch(() => {});
			}
			opened((await invoke("mpv_get", { name: "time-pos" }).catch(() => null)) ?? 0);
			return;
		}
		if (event.event === "seek") {
			state.started = true;
			if (state.loaded) {
				state.start = 0;
			}
			// A chapter skip from Windows' media controls seeks in mpv, not through Silo.
			if (!state.seeking && state.loaded) {
				state.seeking = true;
				fire("seeking");
			}
			return;
		}
		if (event.event === "playback-restart") {
			// The one after a load comes before the seek Silo makes at loadedmetadata.
			if (state.started) {
				settle();
			}
			return;
		}
		if (event.event === "end-file" && event.reason === "error") {
			state.error = { code: 4, message: String(event.error ?? "mpv could not play the file") };
			fire("error");
			return;
		}
		if (event.event !== "property-change") {
			return;
		}
		const data = event.data;
		switch (event.name) {
			case "time-pos":
				// mpv plays on while a reused file is not reported loaded yet; Silo reads the clock's start at loadedmetadata.
				if (state.seeking || data == null || !state.loaded) {
					return;
				}
				state.time = data;
				tracks.forEach((track) => track.update());
				if (performance.now() - lastTick < 250) {
					return;
				}
				lastTick = performance.now();
				fire("timeupdate", "progress");
				return;
			case "pause":
				// A source change pauses without a pause event, as the browser's load algorithm does.
				if (data === state.paused) {
					return;
				}
				state.paused = data;
				fire(data ? "pause" : "play");
				if (!data && state.loaded) {
					fire("playing");
				}
				presence();
				return;
			case "duration":
				state.duration = data ?? NaN;
				fire("durationchange");
				return;
			case "paused-for-cache":
				state.buffering = data;
				if (!state.paused) {
					fire(data ? "waiting" : "playing");
				}
				if (!data && state.loaded) {
					presence();
				}
				return;
			case "demuxer-cache-time":
				state.cached = data ?? 0;
				seekToStart();
				return;
			case "eof-reached":
				if (data) {
					state.ended = true;
					fire("ended");
					presence();
				}
				return;
			case "width":
			case "height":
				state[event.name] = data ?? 0;
				fire("resize");
				return;
			case "volume":
				state.volume = data / 100;
				fire("volumechange");
				return;
			case "mute":
				state.muted = data;
				fire("volumechange");
				return;
			case "speed":
				state.speed = data;
				fire("ratechange");
				presence();
				return;
			case "frame-drop-count":
				state.dropped = data ?? 0;
				return;
		}
	}

	const nativeSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
	Object.defineProperty(HTMLMediaElement.prototype, "src", {
		...nativeSrc,
		set(src) {
			if (!(this instanceof HTMLVideoElement) || !stream.test(new URL(src, location.href).pathname)) {
				nativeSrc.set.call(this, src);
				return;
			}
			load(this, src);
		},
	});

	// Only in fullscreen, not in a window: switching the display's mode makes the picture lag.
	async function matchRefreshRate() {
		const fps = video && state.loaded && document.fullscreenElement
			? await invoke("mpv_get", { name: "container-fps" }).catch(() => null)
			: null;
		invoke("match_refresh_rate", { fps });
	}

	addEventListener("fullscreenchange", matchRefreshRate);
	addEventListener("pagehide", () => {
		stop();
		release();
		matchRefreshRate();
	});
	// Silo stops a playback on pagehide, which a closing window does not get in time.
	window.__TAURI__.event.listen("close-requested", () => {
		if (!/^\/(live\/)?watch(\/|$)/.test(location.pathname)) {
			return window.__TAURI__.event.emit("closable");
		}
		dispatchEvent(new PageTransitionEvent("pagehide"));
	});
	addEventListener("keydown", (e) => {
		if (e.ctrlKey && e.key === ",") {
			invoke("open_settings");
		}
	});
	// WebView2 takes the window getting focus as keyboard focus, so Silo's menus left a focus ring after a click.
	const pointerFocus = document.createElement("style");
	pointerFocus.textContent = ":focus-visible:not(input, textarea, select) { outline: none !important; box-shadow: none !important; }";
	addEventListener("pointerdown", () => pointerFocus.isConnected || document.head.append(pointerFocus), true);
	addEventListener(
		"keydown",
		(e) => e.isTrusted && !e.altKey && !e.ctrlKey && !e.metaKey && !/^(Audio|Media)/.test(e.key) && pointerFocus.remove(),
		true,
	);

	const badgeStyle = "position: fixed; top: 12px; right: 12px; z-index: 2147483647; padding: 4px 10px; border-radius: 6px;"
		+ " color: white; font: 13px system-ui, sans-serif;";

	// Sign-in in the system browser: PKCE kept in sessionStorage across the reload into Silo's own completion page.
	const random = (size) => base64url(crypto.getRandomValues(new Uint8Array(size)));
	const base64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	window.__TAURI__.event.listen("sign-in", async ({ payload }) => {
		const signIn = { verifier: random(32), state: random(16) };
		sessionStorage.setItem("grain-sign-in", JSON.stringify(signIn));
		const url = new URL(payload);
		url.searchParams.set("code_challenge", base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signIn.verifier))));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("app_state", signIn.state);
		invoke("open_sign_in", { url: url.href });
	});
	window.__TAURI__.event.listen("signed-in", ({ payload }) => {
		const signIn = JSON.parse(sessionStorage.getItem("grain-sign-in"));
		if (location.hostname === "tauri.localhost" || !signIn) {
			return;
		}
		const url = new URL(payload);
		const code = url.searchParams.get("code");
		if (url.searchParams.get("state") !== signIn.state || url.searchParams.get("iss") !== location.origin || !code) {
			sessionStorage.removeItem("grain-sign-in");
			location.assign(`/login?error=oauth_failed&reason=${encodeURIComponent(code ? "session_expired" : url.searchParams.get("error"))}`);
			return;
		}
		sessionStorage.setItem("grain-sign-in", JSON.stringify({ ...signIn, returned: true }));
		location.assign(`/login/oauth-complete?code=${encodeURIComponent(code)}`);
	});
	// The code was never redeemed with our verifier: Silo changed its completion page.
	if (JSON.parse(sessionStorage.getItem("grain-sign-in"))?.returned) {
		setTimeout(() => sessionStorage.getItem("grain-sign-in") && signInFailed(), 10000);
	}
	function signInFailed() {
		sessionStorage.removeItem("grain-sign-in");
		notice("Sign-in through the browser failed");
	}
	window.__TAURI__.event.listen("tmdb-key-invalid", () => notice("The TMDB API key is no longer valid"));
	window.__TAURI__.event.listen("discord-changed", presence);
	function notice(text) {
		const element = document.createElement("div");
		element.textContent = text;
		element.style.cssText = `${badgeStyle} background: #b91c1c;`;
		document.body.append(element);
		setTimeout(() => element.remove(), 10000);
	}

	// Profile menu item to open Grain settings.
	new MutationObserver(() => {
		const settings = document.querySelector('[role="menu"]:has(.lucide-log-out) [role="menuitem"]:has(> .lucide-settings)');
		if (!settings || settings.nextElementSibling?.dataset.grain === "") {
			return;
		}
		const item = settings.cloneNode(true);
		item.dataset.grain = "";
		item.lastChild.textContent = "Grain";
		const icon = item.querySelector(".lucide-settings");
		icon.setAttribute("viewBox", "0 0 64 64");
		icon.innerHTML = [15.5, 32, 48.5].map((y, i) => `<rect x="14" y="${y - 5.5}" width="36" height="11" rx="5.5" `
			+ `transform="rotate(-22 32 ${y})" fill="currentColor" stroke="none" opacity="${1 - i * 0.25}"/>`).join("");
		item.addEventListener("pointermove", () => item.focus());
		item.addEventListener("click", () => {
			invoke("open_settings");
			item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		settings.after(item);
	}).observe(document, { childList: true, subtree: true });

	// A video planned for mpv but playing outside it: a red badge. A closable notice for an HLS stream the server planned.
	const badge = document.createElement("div");
	badge.style.cssText = badgeStyle;
	const label = badge.appendChild(document.createElement("span"));
	const close = badge.appendChild(document.createElement("span"));
	close.textContent = "✕";
	close.style.cssText = "margin-left: 8px; opacity: 0.8;";
	badge.addEventListener("click", () => (noticeShown = 0));
	let failingSince = null;
	setInterval(() => {
		if (!session || watchingLive() || ![...document.querySelectorAll("video")].some((v) => v !== video && !v.paused)) {
			failingSince = null;
			badge.remove();
			return;
		}
		if (["original_http", "server_remux_progressive"].includes(delivery)) {
			// Skips the moment between a new plan and Silo stopping the previous player.
			failingSince ??= Date.now();
			if (Date.now() - failingSince < 3000) {
				badge.remove();
				return;
			}
			label.textContent = "Not playing in mpv";
			close.style.display = "none";
			badge.style.background = "#b91c1c";
			badge.style.pointerEvents = "none";
			document.body?.append(badge);
			return;
		}
		failingSince = null;
		noticeShown ??= Date.now();
		if (!delivery?.endsWith("_hls") || Date.now() - noticeShown > 5000) {
			badge.remove();
			return;
		}
		label.textContent = "Browser playback";
		close.style.display = "";
		badge.style.background = "#52525b";
		badge.style.pointerEvents = "auto";
		badge.style.cursor = "pointer";
		document.body?.append(badge);
	}, 1000);
})();
