# CALONE — IPTV Streaming & Diagnostics Web App

CALONE is an IPTV player engine and channel deck migrated to run as a Node.js + React + Vite web application on port 3000.

## Features

- **Channel Deck**: Browse bundled Televizo & Indonesia IPTV M3U/M3U8 playlists plus Protocol Reference streams, filter by group or favorites, search, sort (`Urutan Default`, `Utama & Cadangan`, `Favorit Teratas`, `Nama A–Z`), reorder channels, import remote M3U URLs (including `bit.ly/dhanytv`) or raw M3U text, and configure per-channel DRM.
- **Player**: Adaptive HLS (`hls.js`) and MPEG-DASH (`dashjs`) playback with Widevine/PlayReady/ClearKey configuration, Sedang/Full Layar modes, video scaling (`Fit`, `Stretch`, `Zoom`), channel zapping, primary/backup source switcher, live-edge seek, and a server-side CORS stream proxy.
- **Settings**: 10 configuration categories covering Playback Engine, Streaming Format, Video Quality, Adaptive Bitrate, Audio Track, Subtitle, DRM Settings, Buffer Settings, Network Settings, and Live Streaming.
- **Diagnostics**: Real-time resolution, bitrate vs. bandwidth sparkline chart, dropped frames, codec telemetry, buffer/DRM/network matrix, and engine logs.

## Running Locally

```bash
npm install
npm run dev
```
