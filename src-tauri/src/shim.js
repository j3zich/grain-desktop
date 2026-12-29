(() => {
	localStorage.setItem("silo-player-browser-decoding", "false");
	const { listen, emit } = window.__TAURI__.event;
	const signInKey = "grain-sign-in";

	const containers = ["mkv", "mp4", "webm", "avi", "ts", "m2ts", "wmv", "flv", "ogg", "mp3", "flac"];
	const videoCodecs = ["h264", "hevc", "av1", "vp9", "vp8", "mpeg2video", "mpeg4", "vc1"];
	const audioCodecs = [
		"aac", "mp3", "mp2", "opus", "vorbis", "flac", "alac", "ac3", "eac3", "dts", "truehd", "mlp",
		"pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be", "pcm_s32le", "pcm_s32be", "pcm_f32le", "pcm_f64le",
	];
	const hdr = { hdr10: true, hdr10_plus: true, hlg: true, dolby_vision_profiles: [4, 5, 7, 8, 9, 10] };
	const plans = /^\/api\/v2\/playback\/(start|[^/]+\/replan)$/;
	const watch = /^\/api\/v2\/watch\/[^/]+$/;
	const stream = /^(\/api\/v2\/stream\/[^/]+|.*\/stream\/(direct|remux)\/.+)$/;
	const playback = /^\/api\/v2\/playback\/[^/]+$/;
	const liveStart = /^\/api\/v2\/tv\/channels\/[^/]+\/session$/;

	// Plan requests declare what mpv plays, not what the browser probes.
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

	// What the server planned; mpv's own duration can be just the part read so far.
	let plan = { session: null, delivery: null, file: null, audio: null, duration: 0, offset: 0 };
	let noticeShown = null;
	function planned({ session_id: session, playback_plan: next }) {
		// Silo plays on when the server refuses a change.
		if (!next) {
			return;
		}
		plan = {
			session,
			delivery: next.delivery,
			file: next.effective_media_file_id ?? null,
			audio: next.selected_tracks?.audio?.index ?? null,
			duration: next.source?.duration_seconds ?? 0,
			offset: next.timeline?.timeline_offset_seconds ?? 0,
		};
		noticeShown = null;
	}

	function stopped(path, response) {
		if (live && path === `/api/v2/tv/sessions/${live.session}`) {
			live = null;
			presence();
		} else if (!playback.test(path)) {
			return;
		} else if (path.endsWith(`/${plan.session}`)) {
			plan.session = null;
		}
		response.finally(() => emit("closable")).catch(() => {});
	}

	const grain = { "X-Silo-Device-Name": "Grain on Windows", "X-Silo-Client": "Grain", "X-Silo-Client-Version": "GRAIN_VERSION" };
	const fetch = window.fetch;
	window.fetch = function (input, init) {
		const { pathname: path, searchParams } = new URL(input instanceof Request ? input.url : input, location.href);
		const headers = new Headers(init?.headers);
		const client = Object.entries(grain).filter(([name]) => headers.has(name));
		if (client.length) {
			client.forEach(([name, value]) => headers.set(name, value));
			init = { ...init, headers };
		}
		const planning = plans.test(path) && typeof init?.body === "string";
		if (planning) {
			// The start sends file_id as a string, not the number StartRequestV3 in Silo's protocol-v3.ts declares.
			item = items.get(Number(JSON.parse(init.body).file_id)) ?? item;
			init = { ...init, body: declareMpv(init.body) };
		}
		const signIn = path.endsWith("/api/v2/auth/oauth/complete") && typeof init?.body === "string" && sessionStorage.getItem(signInKey);
		if (signIn) {
			sessionStorage.removeItem(signInKey);
			init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), code_verifier: JSON.parse(signIn).verifier }) };
		}

		const response = fetch.call(this, input, init);
		const read = (use) => response.then((r) => r.clone().json()).then(use, () => {});
		if (planning) {
			read(planned);
		} else if (signIn) {
			response.then((r) => r.ok || signInFailed(), signInFailed);
		} else if (init?.method === "DELETE") {
			stopped(path, response);
		} else if (watch.test(path)) {
			read((detail) => remember(detail, init?.headers));
		} else if (path === "/api/v2/tv/on-now" && searchParams.has("channel_id")) {
			read(({ items }) => {
				channels.set(searchParams.get("channel_id"), items?.[0]);
				presence();
			});
		} else if (liveStart.test(path)) {
			read(({ id, channel_id: channel }) => {
				live = id ? { session: id, channel } : null;
				presence();
			});
		}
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

	const plays = (except) => [...document.querySelectorAll("video")].some((v) => v !== except && !v.paused);
	const ranges = (start, end) => ({ length: end > start ? 1 : 0, start: () => start, end: () => end });

	function override(el, property, value) {
		const before = [el.style.getPropertyValue(property), el.style.getPropertyPriority(property)];
		el.style.setProperty(property, value, "important");
		return () => el.style.setProperty(property, ...before);
	}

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

	// Keeps mpv's picture inside the element, which Silo shrinks for the post-roll screen.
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

	// Covers the corners of mpv's square picture under a rounded element.
	let rounded = null;
	function round() {
		let el = video;
		while (el && !parseFloat(getComputedStyle(el).borderTopLeftRadius)) {
			el = el.parentElement;
		}
		if (rounded?.el === el) {
			return;
		}
		rounded?.restore();
		rounded = el && { el, restore: override(el, "outline", `${getComputedStyle(el).borderTopLeftRadius} solid black`) };
	}

	// Hides what paints under the element (the post-roll backdrop), which would cover mpv.
	const hidden = new Map();
	function uncover(rect) {
		const stack = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
		const at = stack.indexOf(video);
		if (at < 0) {
			return;
		}
		for (const el of stack.slice(at + 1)) {
			const style = getComputedStyle(el);
			const paints = style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.backgroundImage !== "none" || el instanceof HTMLImageElement || el instanceof HTMLCanvasElement;
			if (!paints || el.contains(video) || hidden.has(el)) {
				continue;
			}
			hidden.set(el, override(el, "visibility", "hidden"));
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
		if (state.loaded && state.start && (plan.delivery === "original_http" || state.cached >= state.start)) {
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
		seekable: { get: () => ranges(0, plan.delivery === "original_http" ? state.duration || 0 : 0) },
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
			backgrounds.push(override(el, "background", "transparent"));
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
		backgrounds.forEach((restore) => restore());
		Object.assign(state, { src: "", loaded: false });
		backgrounds = [];
		backdrop.remove();
		resized.disconnect();
		mutated.disconnect();
		removeEventListener("resize", refit);
		margins = "";
		covered = null;
		invoke("plugin:libmpv|set_video_margin_ratio", { ratio: { left: 0, top: 0, right: 0, bottom: 0 }, windowLabel: "main" });
		hidden.forEach((restore) => restore());
		hidden.clear();
		rounded?.restore();
		rounded = null;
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
		const original = plan.delivery === "original_http" ? plan.file : null;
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
		listening ??= listen("mpv-event-main", ({ payload }) => onEvent(payload));
		await listening;
		await setProperty("pause", true);
		await setProperty("volume", state.volume * 100);
		await setProperty("mute", state.muted);
		await setProperty("force-media-title", item.title ?? "");
		if (current !== loads || video !== element) {
			return;
		}
		const aid = plan.audio === null ? null : plan.audio + 1;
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
		invoke("discord_presence", { time: Date.now(), media: videoPresence() ?? livePresence() });
	}

	function videoPresence() {
		if (!video || !state.loaded || state.ended || !item.discord) {
			return null;
		}
		return {
			...item.discord,
			details: presenceText(item.discord.details),
			state: presenceText(item.discord.state),
			paused: state.paused,
			position: (state.time + plan.offset - (plan.delivery === "original_http" ? state.origin : 0)) / state.speed,
			duration: plan.duration / state.speed,
		};
	}

	function livePresence() {
		const { channel, now, upcoming = [] } = (watchingLive() && channels.get(live.channel)) || {};
		// Silo removes the video when the channel stops.
		if (!channel || !document.querySelector("video")) {
			return null;
		}
		const paused = !plays();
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

	// Kept for a replan, which often only switches the audio track of the same file.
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
		switch (event.event) {
			case "file-loaded":
				if (item.thumbnail) {
					thumbnail(item.thumbnail).catch(() => {});
				}
				opened((await invoke("mpv_get", { name: "time-pos" }).catch(() => null)) ?? 0);
				return;
			case "seek":
				state.started = true;
				if (!state.loaded) {
					return;
				}
				state.start = 0;
				// A chapter skip from Windows' media controls seeks in mpv, not through Silo.
				if (!state.seeking) {
					state.seeking = true;
					fire("seeking");
				}
				return;
			case "playback-restart":
				// The one after a load comes before the seek Silo makes at loadedmetadata.
				if (state.started) {
					settle();
				}
				return;
			case "end-file":
				if (event.reason === "error") {
					state.error = { code: 4, message: String(event.error ?? "mpv could not play the file") };
					fire("error");
				}
				return;
			case "property-change":
				onProperty(event.name, event.data);
				return;
		}
	}

	function onProperty(name, data) {
		switch (name) {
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
				state[name] = data ?? 0;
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
	listen("close-requested", () => {
		if (!/^\/(live\/)?watch(\/|$)/.test(location.pathname)) {
			return emit("closable");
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
	listen("sign-in", async ({ payload }) => {
		const signIn = { verifier: random(32), state: random(16) };
		sessionStorage.setItem(signInKey, JSON.stringify(signIn));
		const url = new URL(payload);
		url.searchParams.set("code_challenge", base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signIn.verifier))));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("app_state", signIn.state);
		invoke("open_sign_in", { url: url.href });
	});
	listen("signed-in", ({ payload }) => {
		const signIn = JSON.parse(sessionStorage.getItem(signInKey));
		if (location.hostname === "tauri.localhost" || !signIn) {
			return;
		}
		const url = new URL(payload);
		const code = url.searchParams.get("code");
		if (url.searchParams.get("state") !== signIn.state || url.searchParams.get("iss") !== location.origin || !code) {
			sessionStorage.removeItem(signInKey);
			location.assign(`/login?error=oauth_failed&reason=${encodeURIComponent(code ? "session_expired" : url.searchParams.get("error"))}`);
			return;
		}
		sessionStorage.setItem(signInKey, JSON.stringify({ ...signIn, returned: true }));
		location.assign(`/login/oauth-complete?code=${encodeURIComponent(code)}`);
	});
	// The code was never redeemed with our verifier: Silo changed its completion page.
	if (JSON.parse(sessionStorage.getItem(signInKey))?.returned) {
		setTimeout(() => sessionStorage.getItem(signInKey) && signInFailed(), 10000);
	}
	function signInFailed() {
		sessionStorage.removeItem(signInKey);
		notice("Sign-in through the browser failed");
	}
	listen("tmdb-key-invalid", () => notice("The TMDB API key is no longer valid"));
	listen("discord-changed", presence);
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

	// A red badge for a video planned for mpv but playing outside it, a closable notice for an HLS stream.
	const badge = document.createElement("div");
	badge.style.cssText = `${badgeStyle} cursor: pointer;`;
	const label = badge.appendChild(document.createElement("span"));
	const close = badge.appendChild(document.createElement("span"));
	close.textContent = "✕";
	close.style.cssText = "margin-left: 8px; opacity: 0.8;";
	badge.addEventListener("click", () => (noticeShown = 0));
	let failingSince = null;
	setInterval(() => {
		const outside = plan.session && !watchingLive() && plays(video);
		const failing = outside && ["original_http", "server_remux_progressive"].includes(plan.delivery);
		const hls = outside && plan.delivery?.endsWith("_hls");
		// Skips the moment between a new plan and Silo stopping the previous player.
		failingSince = failing ? failingSince ?? Date.now() : null;
		const failed = failing && Date.now() - failingSince >= 3000;
		if (hls) {
			noticeShown ??= Date.now();
		}
		if (!failed && !(hls && Date.now() - noticeShown <= 5000)) {
			badge.remove();
			return;
		}
		label.textContent = failed ? "Not playing in mpv" : "Browser playback";
		close.hidden = failed;
		badge.style.background = failed ? "#b91c1c" : "#52525b";
		badge.style.pointerEvents = failed ? "none" : "auto";
		document.body?.append(badge);
	}, 1000);
})();
