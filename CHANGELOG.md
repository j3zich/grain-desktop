# Changelog

## v0.4.2

### Added

- Discord Rich Presence for Silo Live channels, with the current program if they have a guide.

### Fixed

- Updating Grain could stop at "Error opening file for writing" when its file was still locked right after closing. The installer now waits for it.
- The "Not playing in mpv" badge showed over videos not meant for mpv, such as Silo Live channels.
- Closing Grain on a Silo Live channel left the playback running in Silo.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.4.1...v0.4.2

## v0.4.1

### Fixed

- Updating Grain could fail with "Failed to kill Grain" when another program, such as an antivirus, had it open. Caused by [a bug in Tauri](https://github.com/tauri-apps/tauri/issues/16809), which builds the installer.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.4.0...v0.4.1

## v0.4.0

> [!IMPORTANT]
> With Silo servers updated since December 21, 2026, older versions of Grain lose Dolby Vision, and some Dolby Vision videos do not play at all. Updating is recommended.

### Added

- Discord Rich Presence: shows what you watch with the Grain logo, or with posters if you add your own TMDB API key. Off by default.
- A link to the release notes in the settings.

### Changed

- The updater uses Windows' own TLS, so its security fixes come with Windows Update.

### Fixed

- HDR and Dolby Vision videos play untouched again with current Silo servers.
- Videos remuxed by the server keep their original audio instead of being converted to stereo AAC.
- Seeking did not work properly in videos remuxed by the server.
- Playback could start over from the beginning when Silo changed the stream.
- The seek bar could show a different position than the one playing.
- The video turned blue when dragging the seek bar out of the window.
- Closing Grain during a video could still leave the playback running in Silo when the server was slow to respond.
- The settings window stayed open after closing Grain.
- Focus rings showing up in the player and after pressing media keys.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.3.0...v0.4.0

## v0.3.0

### Added

- Automatic updates: Grain offers a new version at startup, which can be turned off, or on demand in the settings. Older versions need this one installed by hand.

### Changed

- Clearer layout of the settings.

### Fixed

- Focus rings left behind by Silo's menus after a click.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.2.4...v0.3.0

## v0.2.4

### Added

- Single sign-on (OIDC) opens in your default browser, so passkeys from browser extensions work.

### Changed

- Silo shows Grain and its version as the client.
- The Grain item in Silo's profile menu has Grain's logo.

### Fixed

- Closing Grain during a video left the playback running in Silo.
- A minimized settings window did not come back when opened again.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.2.3...v0.2.4

## v0.2.3

### Added

- A Grain item in Silo's profile menu opens the settings.

### Changed

- Silo lists the device as "Grain on Windows".
- The settings window opens over the center of Grain's window.

### Fixed

- The volume was not kept between videos.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.2.2...v0.2.3

## v0.2.2

### Added

- Media keys and Windows' media controls, with the title and poster.
- Grain remembers the window's size, position and maximized state.
- Silo's "Fill screen" works in mpv.
- A splash screen while the server loads, and an error with the settings when it does not answer.

### Changed

- Starting Grain a second time brings up the running window.
- The badge now tells a video converted by the server (gray) from mpv failing (red).
- New icon.

### Removed

- The "Start maximized" setting, replaced by the remembered window state.

### Fixed

- Slow startup on networks where WebView2's own DNS lookup stalls.
- Silo's playback info always showed 0 dropped frames.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.2.1...v0.2.2

## v0.2.1

First public release.

### Added

- Silo's own web interface with video played in mpv: hardware decoding and HDR passthrough.
- Display refresh rate matched to the video in fullscreen.
- Audio passthrough (AC-3, E-AC-3, DTS, DTS-HD, TrueHD), exclusive output and a fixed channel layout.
- Quick audio track switching without reopening the file.
- A badge when a video does not play in mpv.
- Settings opened with `Ctrl+,`, and support for your own `mpv.conf`.

**Full Changelog**: https://github.com/j3zich/grain-desktop/compare/v0.2.0...v0.2.1
