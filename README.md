# <img src=".github/grain-icon.svg" width="32"> Grain

A <img src=".github/silo-project-icon.svg" height="14"> [Silo](https://github.com/Silo-Server/silo-server) client for Windows that plays video in mpv under the Silo web UI.  
Built on Tauri and Silo's own interface, so new Silo UI features need no Grain update. Picture-in-picture is not supported.

- Hardware decoding and HDR passthrough.
- Display refresh rate matched to the video in fullscreen.
- Audio passthrough (AC-3, E-AC-3, DTS, DTS-HD, TrueHD) to an AV receiver or soundbar, with exclusive output and a fixed channel layout.
- A badge when a video falls back to the browser's player instead of mpv.
- Media keys and Windows' media controls.
- Discord Rich Presence, optionally with posters through your own [<img src=".github/tmdb.svg" height="10" alt="TMDB">](https://www.themoviedb.org) [API key](https://www.themoviedb.org/settings/api).

Download the [latest installer](https://github.com/j3zich/grain-desktop/releases/latest/download/Grain_x64-setup.exe).

`Ctrl+,` or Grain in Silo's profile menu opens the settings.

mpv reads `mpv.conf` from `%LOCALAPPDATA%\com.j3zich.grain`.

## Development

```sh
pnpm install
pnpm setup-lib # downloads mpv into src-tauri/lib
pnpm tauri dev
```

## License

[MIT](LICENSE). UI icons are from [Lucide](https://lucide.dev) ([license](src/lucide-license.txt)).

This product uses the TMDB API but is not endorsed or certified by TMDB.
