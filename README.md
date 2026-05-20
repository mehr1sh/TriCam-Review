# Triple-Camera Live Review System

Real-time multi-camera sports review system for analysts and referees.  
Supports synchronized live playback, instant camera switching, event-based navigation, and offline replay.

---

## Architecture

```
                        ┌──────────────────────────────────┐
                        │         tri_stream_server.py      │
                        │                                   │
  ts_segments_source ──▶│  Stream :8081  (SOURCE HLS)      │
  ts_segments_sink   ──▶│  Stream :8082  (SINK   HLS)      │
  ts_segments_hq     ──▶│  Stream :8083  (HQ     HLS)      │
                        │                                   │
  hls_sync_1645.csv  ──▶│  API    :8080  /sync             │
  flight_shots.csv   ──▶│         :8080  /events           │
  bounce_clips/      ──▶│         :8080  /clips            │
                        └──────────────────────────────────┘
                                        │
                              HTTP (localhost)
                                        │
                        ┌──────────────────────────────────┐
                        │      React + hls.js (port 3000)   │
                        │                                   │
                        │  3 hls.js instances (always on)   │
                        │  CameraSelector  ← instant switch │
                        │  SeekBar + event markers          │
                        │  EventPanel + 3 bounce clips      │
                        │  Review mode (blob VOD, no net)   │
                        └──────────────────────────────────┘
```

### Key design decisions

**3 HLS instances always connected** — all three cameras buffer simultaneously in the background. Switching cameras is a visibility swap + sync-seek, not a reconnect. Black screens and rebuffers are eliminated.

**Review mode via blob VOD** — on entering review, the rolling in-memory segment buffer (last 30 × ~4s = ~2min) for every camera is converted into blob URLs and assembled into a local VOD m3u8. All three live HLS connections are torn down. Zero network activity during replay.

**Sync API** — `/sync_time?from_camera=X&time=T` converts a playback time to per-camera equivalent times using the `hls_sync_1645_triple.csv` wall-clock mapping, enabling frame-accurate cross-camera seeking.

**Event markers** — `flight_shots.csv` bounce events are loaded at startup, projected to per-camera playback times, and rendered as red dots on the seekbar. Clicking a dot opens the EventPanel with three synchronized bounce MP4 clips.

---

## Quick Start

### Prerequisites

- Python 3.9+
- Node.js 18+ / npm

### 1. Start the backend

```bash
cd streaming-move-main
python3 tri_stream_server.py
```

This starts:
- `:8080` — REST API (cameras, sync, events, clips)
- `:8081` — SOURCE HLS stream
- `:8082` — SINK   HLS stream
- `:8083` — HQ     HLS stream

Each stream loops all 90 segments continuously with a 10-segment sliding window.

### 2. Start the frontend

```bash
cd streaming-move-main/player
npm install
npm run dev
```

Open **http://localhost:3000**

---

## Usage Guide

### Camera switching
Click **SOURCE / SINK / HQ** tabs in the header. The colored dot turns solid once a camera has buffered enough to be ready. Switching is near-instant — no rebuffer.

### Event navigation
- Red dots on the seekbar = bounce events from `flight_shots.csv`
- Click a dot to jump to that event and open the bounce inspection panel
- **◀ ▶** buttons (or keyboard ← →) jump to prev/next event
- Hover over the seekbar to see timestamps and nearest event labels

### Review mode
Click **Review** to freeze the current buffer and enter offline replay:
- All live connections destroyed
- Scrubbing, camera switching, and event seeking all work
- Zero network requests
Click **Go Live** to destroy blob VODs, free memory, and reconnect.

### EventPanel
Shows three synchronized bounce clip players (SOURCE / SINK / HQ). Missing clips degrade gracefully. Use **↗ SOURCE/SINK/HQ** buttons to jump the main player to that camera at the event time.

---

## File Reference

| Path | Purpose |
|---|---|
| `streaming-move-main/tri_stream_server.py` | Backend server (streams + API) |
| `streaming-move-main/player/src/App.jsx` | Main app, 3×hls.js instances, camera/review lifecycle |
| `streaming-move-main/player/src/components/CameraSelector.jsx` | Camera tab UI |
| `streaming-move-main/player/src/components/SeekBar.jsx` | DVR seekbar with event markers |
| `streaming-move-main/player/src/components/EventPanel.jsx` | Bounce clip inspection panel |
| `streaming-move-main/player/src/components/LiveBadge.jsx` | Live/paused indicator |
| `sync_reports/ts_segments_{source,sink,hq}/1645/` | Raw MPEG-TS segment files |
| `sync_reports/segments_1645/sync/hls_sync_1645_triple.csv` | Frame-level camera sync table |
| `test_work/cv_output/reader/*/hls_segment_frame_index.csv` | Segment→frame mapping |
| `test_work/cv_output/correlation/flight_shots.csv` | Shot/bounce event data |
| `bounce_clips_share/{source,sink,hq}/` | Pre-rendered bounce MP4 clips |

---

## Assumptions

1. **30 fps** assumed for frame→time conversion (consistent with segment durations / frame counts in CSVs).
2. Bounce clips are served directly from the API server (`/clips?camera=X&file=Y`) to avoid CORS issues.
3. The `TripleStatus=MISSING_HQ` rows in the sync table are skipped; HQ sync falls back to the nearest available row.
4. The original `main.py` and single-camera `player/` are left intact — `tri_stream_server.py` is an additive file.
5. SINK camera uses source-frame space for bounce frame lookup (same frame numbering as SOURCE per the sync table).
