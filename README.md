# <img src=".github/grain-icon.svg" width="32"> Grain

A <img src=".github/silo-project-icon.svg" height="14"> [Silo](https://github.com/Silo-Server/silo-server) client for Windows that plays video in mpv under the Silo web UI.  
Built on Tauri and Silo's own interface, so new Silo UI features need no Grain update. Picture-in-picture is not supported.

- Hardware decoding and HDR passthrough.
- Display refresh rate matched to the video in fullscreen.
- Audio passthrough (AC-3, E-AC-3, DTS, DTS-HD, TrueHD) to an AV receiver or soundbar, with exclusive output and a fixed channel layout.
- A badge when a video falls back to the browser's player instead of mpv.
- Media keys and Windows' media controls.

Download the [latest installer](https://github.com/j3zich/grain-desktop/releases/latest/download/Grain_x64-setup.exe).

`Ctrl+,` opens the settings.

---

Run `pnpm setup-lib` once to download mpv into `src-tauri/lib`.

mpv reads `mpv.conf` from `%LOCALAPPDATA%\com.j3zich.grain`.
