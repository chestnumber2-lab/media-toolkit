# Media Toolkit

Trim video and audio **without re-encoding**, cut out parts, extract audio (original / MP3 / WAV),
remove or replace audio, compress / resize, grab frames and view media info.
Everything runs on the device with ffmpeg (WebAssembly). Files are never uploaded.

- **Android APK** (rebuilt on every push): [Releases → latest → MediaToolkit.apk](../../releases/latest)
- **Web version** (GitHub Pages): `https://chestnumber2-lab.github.io/media-toolkit/`
  (turn on once: Settings → Pages → Source: **GitHub Actions**)

## Using the app
1. Tap **Open file** and pick a video or audio file.
2. Drag the green **IN** and orange **OUT** markers (or type exact times), then choose a tool and export.
3. Exports are saved to **Documents/MediaToolkit** on the phone. Tap **Share / open** to send them
   to WhatsApp, Drive, Gallery, etc.

Trim, cut-out, extract and remove/replace audio take seconds (no re-encode). Compress and
"frame-exact" cuts re-encode on the phone's CPU, so they are slow for long or high-resolution videos.
Files up to about 1–2 GB work best (each export is held in memory before it is saved).

## How it's built
- `web/`: the whole app (plain HTML/JS/CSS; ffmpeg.wasm 0.12 in `web/vendor/`, engine bundled locally)
- `.github/workflows/android.yml`: wraps `web/` with Capacitor 7 and builds a debug-signed APK with a
  fixed key (`android-config/debug.keystore`) so new versions install over old ones.
- Capacitor Filesystem + Share plugins save exports and open the share sheet.
- `.github/workflows/pages.yml`: publishes `web/` to GitHub Pages.

Licences: ffmpeg.wasm wrapper MIT; the ffmpeg core (`web/vendor/core`) is GPL (FFmpeg with libx264).
Sources: https://github.com/ffmpegwasm/ffmpeg.wasm · https://ffmpeg.org
