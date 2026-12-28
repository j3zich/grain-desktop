const { invoke } = window.__TAURI__.core;

const form = document.querySelector("form");
const message = document.querySelector("#message");
const show = (text, ok = false) => {
	message.textContent = text;
	message.classList.toggle("ok", ok);
};
const splash = document.querySelector("#splash");

const reachable = (url) => fetch(url, { mode: "no-cors", signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
const keyWorks = (key) => fetch(`https://api.themoviedb.org/3/authentication?api_key=${encodeURIComponent(key)}`, {
	signal: AbortSignal.timeout(10_000),
}).then((r) => r.status !== 401, () => true);

const settings = await invoke("get_settings");
const main = window.__TAURI__.window.getCurrentWindow().label === "main";
if (main && settings.server) {
	splash.hidden = false;
	if (await reachable(settings.server)) {
		location.replace(settings.server);
	} else {
		splash.hidden = true;
		show(`${settings.server} does not answer.`);
	}
}
form.hidden = !splash.hidden;
form.elements.server.value = settings.server ?? "";
form.elements.matchRefreshRate.checked = settings.matchRefreshRate;
form.elements.exclusiveAudio.checked = settings.exclusiveAudio;
form.elements.audioChannels.value = settings.audioChannels;
form.elements.checkUpdates.checked = settings.checkUpdates;
form.elements.discord.checked = settings.discord;
form.elements.tmdbKey.value = settings.tmdbKey;
const showKey = () => (form.elements.tmdbKey.style.visibility = form.elements.discord.checked ? "" : "hidden");
showKey();
form.elements.discord.addEventListener("change", showKey);
form.elements.tmdbKey.addEventListener("focus", (e) => (e.target.type = "text"));
form.elements.tmdbKey.addEventListener("blur", (e) => (e.target.type = "password"));
for (const input of form.querySelectorAll("[name=passthrough]")) {
	input.checked = settings.passthrough.includes(input.value);
}

const checkUpdate = document.querySelector("#check-update");
const checkLabel = checkUpdate.textContent;
checkUpdate.addEventListener("click", async () => {
	show("");
	checkUpdate.disabled = true;
	checkUpdate.textContent = "Checking…";
	await invoke("check_update").then((latest) => latest && show(latest, true), (err) => show(String(err)));
	checkUpdate.disabled = false;
	checkUpdate.textContent = checkLabel;
});

document.querySelector("#release-notes").addEventListener("click", () => invoke("open_release_notes"));

form.addEventListener("submit", async (e) => {
	e.preventDefault();
	const data = new FormData(form);
	const value = String(data.get("server")).trim();
	const server = URL.parse(value.includes("://") ? value : `https://${value}`)?.href;
	const answers = server && ((server === settings.server && !main) || (await reachable(server)));
	if (!answers) {
		show(`${value} does not answer.`);
		return;
	}
	const tmdbKey = String(data.get("tmdbKey")).trim();
	const accepted = !data.has("discord") || !tmdbKey || tmdbKey === settings.tmdbKey || (await keyWorks(tmdbKey));
	if (!accepted) {
		show("The TMDB API key is not valid.\nUse the shorter one.");
		return;
	}
	try {
		await invoke("save_settings", {
			settings: {
				server,
				matchRefreshRate: data.has("matchRefreshRate"),
				passthrough: data.getAll("passthrough"),
				exclusiveAudio: data.has("exclusiveAudio"),
				audioChannels: data.get("audioChannels"),
				checkUpdates: data.has("checkUpdates"),
				discord: data.has("discord"),
				tmdbKey,
			},
		});
	} catch (err) {
		show(String(err));
	}
});
