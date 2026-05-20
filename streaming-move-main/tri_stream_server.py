#!/usr/bin/env python3
"""
Triple-camera live stream server for the sports review system.

Serves 3 independent looping HLS streams (source/sink/hq) and provides
sync, event, and camera APIs for the frontend.

Ports: 8081=source  8082=sink  8083=hq  8080=API
"""

import csv, json, time, threading, shutil, re
from pathlib import Path
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
import logging

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger(__name__)

BASE = Path(__file__).parent.parent  # Assignment root

CAMERA_DIRS = {
    "source": BASE / "sync_reports/ts_segments_source/1645",
    "sink":   BASE / "sync_reports/ts_segments_sink/1645",
    "hq":     BASE / "sync_reports/ts_segments_hq/1645",
}
FRAME_INDEX_FILES = {
    "source": BASE / "test_work/cv_output/reader/source/hls_segment_frame_index.csv",
    "sink":   BASE / "test_work/cv_output/reader/sink/hls_segment_frame_index.csv",
    "hq":     BASE / "test_work/cv_output/reader/hq/hls_segment_frame_index.csv",
}
SYNC_FILE   = BASE / "sync_reports/segments_1645/sync/hls_sync_1645_triple.csv"
EVENTS_FILE = BASE / "test_work/cv_output/correlation/flight_shots.csv"
BOUNCE_DIRS = {
    "source": BASE / "bounce_clips_share/source",
    "sink":   BASE / "bounce_clips_share/sink",
    "hq":     BASE / "bounce_clips_share/hq",
}

CAMERA_PORTS = {"source": 8081, "sink": 8082, "hq": 8083}
API_PORT     = 8080
WINDOW_SIZE  = 150
SERVE_DIRS   = {}   # populated in main() before threads start
STREAM_STATE = {}

# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def parse_playlist(path):
    segs, lines = [], Path(path).read_text().splitlines()
    i = 0
    while i < len(lines):
        if lines[i].startswith("#EXTINF:"):
            dur = float(lines[i].split(":")[1].rstrip(","))
            seg = lines[i + 1].strip()
            segs.append((dur, seg))
            i += 2
        else:
            i += 1
    return segs


def load_frame_index(path):
    idx = {}
    with open(path) as f:
        for row in csv.DictReader(f):
            idx[int(row["segment_index"])] = {
                "seg_basename":           row["seg_basename"],
                "cumulative_start_frame": int(row["cumulative_start_frame"]),
                "frame_count":            int(row["frame_count"]),
            }
    return idx


def load_sync_table(path):
    rows = []
    with open(path) as f:
        for row in csv.DictReader(f):
            try:
                hq_idx = int(row["HQ_Index"]) if row.get("HQ_Index", "").strip() else None
                rows.append({
                    "Source_Index":   int(row["Source_Index"]),
                    "Sink_Index":     int(row["Sink_Index"]),
                    "HQ_Index":       hq_idx,
                    "Source_Wall_ns": int(row["Source_Wall_ns"]) if row.get("Source_Wall_ns", "").strip() else 0,
                    "HQ_Wall_ns":     int(row["HQ_Wall_ns"])     if row.get("HQ_Wall_ns", "").strip()     else 0,
                })
            except (ValueError, KeyError):
                pass
    return rows


def build_frame_entries(frame_index):
    return sorted(frame_index.values(), key=lambda x: x["cumulative_start_frame"])


def frame_to_seg_index(entries, frame):
    """Binary search: return index into entries for segment containing frame."""
    lo, hi = 0, len(entries) - 1
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if entries[mid]["cumulative_start_frame"] <= frame:
            lo = mid
        else:
            hi = mid - 1
    return lo


def compute_seg_times(cam_playlists):
    times = []
    t = 0.0
    for dur, _ in cam_playlists:
        times.append(t)
        t += dur
    return times


def frame_to_time(entries, seg_times, frame):
    """Convert a frame number to a playback time (seconds)."""
    si = frame_to_seg_index(entries, frame)
    seg_start_frame = entries[si]["cumulative_start_frame"]
    offset = (frame - seg_start_frame) / 30.0
    base_t = seg_times[si] if si < len(seg_times) else seg_times[-1]
    return base_t + offset, si


# ---------------------------------------------------------------------------
# Load data at module level
# ---------------------------------------------------------------------------

log.info("Loading camera data...")

PLAYLISTS     = {cam: parse_playlist(CAMERA_DIRS[cam] / "playlist.m3u8") for cam in CAMERA_DIRS}
FRAME_IDXS    = {cam: load_frame_index(FRAME_INDEX_FILES[cam])           for cam in FRAME_INDEX_FILES}
FRAME_ENTRIES = {cam: build_frame_entries(FRAME_IDXS[cam])                for cam in FRAME_IDXS}
SEG_TIMES     = {cam: compute_seg_times(PLAYLISTS[cam])                   for cam in PLAYLISTS}
SYNC_ROWS     = load_sync_table(SYNC_FILE)

INDEX_KEYS = {"source": "Source_Index", "sink": "Sink_Index", "hq": "HQ_Index"}

# Pre-filter sync rows that have all three cameras (for full sync lookups)
FULL_SYNC_ROWS = [r for r in SYNC_ROWS if r["HQ_Index"] is not None]

# Per-camera sorted arrays of (frame_index, row) for fast nearest-row lookup
def _build_sorted(cam):
    key = INDEX_KEYS[cam]
    rows = [(r[key], r) for r in SYNC_ROWS if r[key] is not None]
    rows.sort(key=lambda x: x[0])
    return rows

SORTED_SYNC = {cam: _build_sorted(cam) for cam in ["source", "sink", "hq"]}

# Total durations per camera (for modulo wrap in looping streams)
TOTAL_DURATION = {cam: sum(d for d, _ in PLAYLISTS[cam]) for cam in PLAYLISTS}


def nearest_sync_row(cam, frame):
    """Return the SYNC_ROWS row nearest to `frame` for `cam` using binary search."""
    arr = SORTED_SYNC[cam]
    if not arr:
        return None
    lo, hi = 0, len(arr) - 1
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if arr[mid][0] <= frame:
            lo = mid
        else:
            hi = mid - 1
    candidates = [arr[lo]]
    if lo + 1 < len(arr):
        candidates.append(arr[lo + 1])
    return min(candidates, key=lambda x: abs(x[0] - frame))[1]


# ---------------------------------------------------------------------------
# Build bounce clip index: frame -> {source, sink, hq} filename
# ---------------------------------------------------------------------------

def build_clip_index():
    idx = {}  # bounce_frame -> {cam: filename}
    for cam in ["source", "sink", "hq"]:
        d = BOUNCE_DIRS[cam]
        for f in d.glob("bounce_*.mp4"):
            m = re.match(r"bounce_(\d+)_\d+\.mp4", f.name)
            if m:
                frame = int(m.group(1))
                if frame not in idx:
                    idx[frame] = {}
                idx[frame][cam] = f.name
    return idx

CLIP_INDEX = build_clip_index()
log.info(f"Indexed {len(CLIP_INDEX)} bounce clip sets")


# ---------------------------------------------------------------------------
# Build events
# ---------------------------------------------------------------------------

def load_events():
    events = []
    with open(EVENTS_FILE) as f:
        for row in csv.DictReader(f):
            if row.get("counts_as_shot", "0") != "1":
                continue

            shot_id      = row["shot_id"]
            bounce_frame = int(row["bounce_frame"]) if row.get("bounce_frame", "").strip() else None
            bounce_hq    = int(row["bounce_hq_frame"]) if row.get("bounce_hq_frame", "").strip() else None

            # Per-camera playback times
            per_cam = {}
            for cam in ["source", "sink", "hq"]:
                bf = bounce_hq if cam == "hq" else bounce_frame
                if bf is None:
                    per_cam[cam] = {"time": None, "seg": None}
                    continue
                try:
                    t, si = frame_to_time(FRAME_ENTRIES[cam], SEG_TIMES[cam], bf)
                    per_cam[cam] = {"time": round(t, 3), "seg": si}
                except Exception:
                    per_cam[cam] = {"time": None, "seg": None}

            # Clip filenames — look up by bounce_frame in the pre-built index
            clips = {}
            for cam in ["source", "sink", "hq"]:
                if bounce_frame is not None and bounce_frame in CLIP_INDEX:
                    clips[cam] = CLIP_INDEX[bounce_frame].get(cam)
                else:
                    clips[cam] = None

            events.append({
                "shot_id":        shot_id,
                "bounce_frame":   bounce_frame,
                "bounce_hq_frame":bounce_hq,
                "bounce_x": float(row["bounce_x"]) if row.get("bounce_x", "").strip() else None,
                "bounce_y": float(row["bounce_y"]) if row.get("bounce_y", "").strip() else None,
                "bounce_z": float(row["bounce_z"]) if row.get("bounce_z", "").strip() else None,
                "times": per_cam,
                "clips": clips,
            })
    return events


EVENTS = load_events()
log.info(f"Loaded {len(EVENTS)} events")

resolved = sum(1 for e in EVENTS if any(e["clips"].get(c) for c in ["source","sink","hq"]))
log.info(f"Events with at least one clip: {resolved}/{len(EVENTS)}")


# ---------------------------------------------------------------------------
# Sync computation
# ---------------------------------------------------------------------------

def compute_sync_result(row):
    """Given a sync row, return per-camera {frame, seg, time} dict."""
    result = {}
    for cam in ["source", "sink", "hq"]:
        idx = row[INDEX_KEYS[cam]]
        if idx is None:
            result[cam] = {"frame": None, "seg": None, "time": None}
            continue
        entries   = FRAME_ENTRIES[cam]
        seg_times = SEG_TIMES[cam]
        si = frame_to_seg_index(entries, idx)
        t  = seg_times[si] if si < len(seg_times) else 0.0
        seg_start_frame = entries[si]["cumulative_start_frame"]
        offset = (idx - seg_start_frame) / 30.0
        result[cam] = {"frame": idx, "seg": si, "time": round(t + offset, 3)}
    return result


def sync_from_frame(from_cam, frame):
    row = nearest_sync_row(from_cam, frame)
    if row is None:
        return {cam: {"frame": None, "seg": None, "time": None} for cam in ["source","sink","hq"]}
    return compute_sync_result(row)


def sync_from_time(from_cam, from_time):
    """Convert a playback time to a frame, then sync."""
    total = TOTAL_DURATION[from_cam]
    loops = 0
    if total > 0:
        loops = int(from_time // total)
        from_time = from_time % total

    times   = SEG_TIMES[from_cam]
    entries = FRAME_ENTRIES[from_cam]

    si = 0
    for i, t in enumerate(times):
        if t <= from_time:
            si = i
    seg_start_frame  = entries[si]["cumulative_start_frame"]
    frame_offset     = from_time - times[si]
    frame            = seg_start_frame + int(frame_offset * 30)
    
    result = sync_from_frame(from_cam, frame)
    
    # Re-apply loop offset so the target time maps to the same absolute continuous timeline
    for cam, data in result.items():
        if data["time"] is not None:
            # We must use loops * TOTAL_DURATION[cam] because each camera wraps at its own total
            data["time"] = round(data["time"] + (loops * TOTAL_DURATION[cam]), 3)
            
    return result


# ---------------------------------------------------------------------------
# HLS streaming
# ---------------------------------------------------------------------------

def write_playlist_file(path, window, media_seq):
    lines = [
        "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:6",
        f"#EXT-X-MEDIA-SEQUENCE:{media_seq}",
    ]
    for dur, name in window:
        lines.append(f"#EXTINF:{dur:.6f},")
        lines.append(name)
    Path(path).write_text("\n".join(lines) + "\n")


def stream_loop(cam):
    serve_dir = SERVE_DIRS[cam]
    state     = STREAM_STATE[cam]
    segs      = PLAYLISTS[cam]
    src_dir   = CAMERA_DIRS[cam]
    total     = len(segs)

    window, media_seq, cursor = [], 0, 0

    # Pre-copy all segment files once at startup for faster initial serving
    for _, name in segs:
        dst = serve_dir / name
        if not dst.exists():
            shutil.copy2(src_dir / name, dst)
    log.info(f"[{cam}] All segments pre-copied to serve dir")

    next_release = time.monotonic()

    while True:
        dur, name = segs[cursor % total]

        window.append((dur, name))
        if len(window) > WINDOW_SIZE:
            window.pop(0)
            media_seq += 1

        with state["lock"]:
            state["window"]      = list(window)
            state["media_seq"]   = media_seq
            state["current_seg"] = cursor % total

        write_playlist_file(serve_dir / "live.m3u8", window, media_seq)

        cursor += 1
        next_release += dur
        
        sleep_time = next_release - time.monotonic()
        if sleep_time > 0:
            time.sleep(sleep_time)
        else:
            # We're behind — don't sleep, catch up
            next_release = time.monotonic()


# ---------------------------------------------------------------------------
# HTTP handlers
# ---------------------------------------------------------------------------

CORS_HEADERS = [
    ("Access-Control-Allow-Origin",  "*"),
    ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
    ("Access-Control-Allow-Headers", "Range, Content-Type"),
    ("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length"),
]


def send_cors(handler):
    for k, v in CORS_HEADERS:
        handler.send_header(k, v)


def make_stream_handler(cam):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass  # suppress per-request noise

        def do_OPTIONS(self):
            self.send_response(204)
            send_cors(self)
            self.end_headers()

        def _resolve(self):
            """Return (file_path, content_type) or (None, None) if not found."""
            serve_dir = SERVE_DIRS[cam]
            rel = self.path.lstrip("/").split("?")[0]
            file_path = serve_dir / (rel if rel else "live.m3u8")
            if not file_path.exists():
                return None, None
            ct = "application/vnd.apple.mpegurl" if rel.endswith(".m3u8") else "video/mp2t"
            return file_path, ct

        def do_HEAD(self):
            file_path, ct = self._resolve()
            if file_path is None:
                self.send_response(404); send_cors(self); self.end_headers(); return
            size = file_path.stat().st_size
            self.send_response(200)
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(size))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-cache, no-store")
            send_cors(self)
            self.end_headers()

        def do_GET(self):
            file_path, ct = self._resolve()
            if file_path is None:
                self.send_response(404); send_cors(self); self.end_headers(); return

            data = file_path.read_bytes()
            size = len(data)

            # Handle byte-range requests (needed for TS seeking by some players)
            range_hdr = self.headers.get("Range")
            if range_hdr and range_hdr.startswith("bytes="):
                try:
                    parts = range_hdr[6:].split("-")
                    start = int(parts[0]) if parts[0] else 0
                    end   = int(parts[1]) if parts[1] else size - 1
                    end   = min(end, size - 1)
                    chunk = data[start:end + 1]
                    self.send_response(206)
                    self.send_header("Content-Type", ct)
                    self.send_header("Content-Length", str(len(chunk)))
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Cache-Control", "no-cache, no-store")
                    send_cors(self)
                    self.end_headers()
                    self.wfile.write(chunk)
                    return
                except Exception:
                    pass  # fall through to full response

            self.send_response(200)
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(size))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-cache, no-store")
            send_cors(self)
            self.end_headers()
            self.wfile.write(data)

    return Handler


class APIHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # Only log interesting API requests for the demo video
        msg = fmt % args
        if "/sync_time" in msg:
            log.info(f"🔄 \033[96mCAMERA SYNC TRIGGERED\033[0m: {msg.split(' ')[1]}")
        elif "/events" in msg:
            log.info(f"📊 \033[93mFETCHING EVENTS\033[0m: {msg.split(' ')[1]}")
        elif "/clips" in msg:
            log.info(f"🎬 \033[95mSTREAMING CLIP\033[0m: {msg.split(' ')[1]}")

    def send_json(self, data, code=200):
        body = json.dumps(data, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        send_cors(self)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        send_cors(self)
        self.end_headers()

    def _serve_clip_with_range(self, clip_path):
        """Serve an MP4 clip file with proper byte-range support."""
        data = clip_path.read_bytes()
        size = len(data)

        range_hdr = self.headers.get("Range")
        if range_hdr and range_hdr.startswith("bytes="):
            try:
                parts = range_hdr[6:].split("-")
                start = int(parts[0]) if parts[0] else 0
                end   = int(parts[1]) if parts[1] else size - 1
                end   = min(end, size - 1)
                chunk = data[start:end + 1]
                self.send_response(206)
                self.send_header("Content-Type",   "video/mp4")
                self.send_header("Content-Length", str(len(chunk)))
                self.send_header("Content-Range",  f"bytes {start}-{end}/{size}")
                self.send_header("Accept-Ranges",  "bytes")
                send_cors(self)
                self.end_headers()
                self.wfile.write(chunk)
                return
            except Exception:
                pass

        self.send_response(200)
        self.send_header("Content-Type",   "video/mp4")
        self.send_header("Content-Length", str(size))
        self.send_header("Accept-Ranges",  "bytes")
        send_cors(self)
        self.end_headers()
        self.wfile.write(data)

    def do_HEAD(self):
        parsed = urlparse(self.path)
        qs     = parse_qs(parsed.query)
        path   = parsed.path.rstrip("/")

        if path == "/clips":
            cam   = qs.get("camera", ["source"])[0]
            fname = qs.get("file",   [""])[0]
            if fname and cam in BOUNCE_DIRS:
                cp = BOUNCE_DIRS[cam] / fname
                if cp.exists():
                    self.send_response(200)
                    self.send_header("Content-Type",   "video/mp4")
                    self.send_header("Content-Length", str(cp.stat().st_size))
                    self.send_header("Accept-Ranges",  "bytes")
                    send_cors(self)
                    self.end_headers()
                    return
        self.send_response(404); send_cors(self); self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        qs     = parse_qs(parsed.query)
        path   = parsed.path.rstrip("/")

        try:
            if path == "/ping":
                self.send_json({"ok": True, "ts": time.time()})

            elif path == "/cameras":
                self.send_json({
                    cam: f"http://localhost:{CAMERA_PORTS[cam]}/live.m3u8"
                    for cam in CAMERA_PORTS
                })

            elif path == "/status":
                out = {}
                for cam, state in STREAM_STATE.items():
                    with state["lock"]:
                        out[cam] = {
                            "current_seg": state["current_seg"],
                            "media_seq":   state["media_seq"],
                            "window_size": len(state["window"]),
                            "total_segs":  len(PLAYLISTS[cam]),
                        }
                self.send_json(out)

            elif path == "/events":
                self.send_json(EVENTS)

            elif path == "/sync":
                # ?from_camera=source&from_seg=45  (from_seg = frame number)
                from_cam   = qs.get("from_camera", ["source"])[0]
                from_frame = int(qs.get("from_seg", [0])[0])
                self.send_json(sync_from_frame(from_cam, from_frame))

            elif path == "/sync_time":
                # ?from_camera=source&time=12.34
                from_cam  = qs.get("from_camera", ["source"])[0]
                from_time = float(qs.get("time", [0])[0])
                self.send_json(sync_from_time(from_cam, from_time))

            elif path == "/clips":
                # ?camera=source&file=bounce_50_00000.mp4
                cam   = qs.get("camera", ["source"])[0]
                fname = qs.get("file",   [""])[0]
                if not fname or cam not in BOUNCE_DIRS:
                    self.send_response(400); send_cors(self); self.end_headers(); return
                clip_path = BOUNCE_DIRS[cam] / fname
                if not clip_path.exists():
                    self.send_response(404); send_cors(self); self.end_headers(); return
                self._serve_clip_with_range(clip_path)

            else:
                self.send_response(404)
                send_cors(self)
                self.end_headers()

        except Exception as e:
            log.exception(f"API error on {self.path}: {e}")
            try:
                self.send_response(500)
                send_cors(self)
                self.end_headers()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

def main():
    # Set up serve dirs BEFORE starting any threads or handlers
    for cam in CAMERA_DIRS:
        d = Path(__file__).parent / f"serve_{cam}"
        d.mkdir(exist_ok=True)
        pl = d / "live.m3u8"
        if pl.exists():
            pl.unlink()
        SERVE_DIRS[cam] = d
        STREAM_STATE[cam] = {
            "lock":        threading.Lock(),
            "window":      [],
            "media_seq":   0,
            "current_seg": 0,
        }

    for cam in CAMERA_DIRS:
        t = threading.Thread(target=stream_loop, args=(cam,), daemon=True, name=f"stream-{cam}")
        t.start()
        log.info(f"Stream loop started: {cam}")

    for cam, port in CAMERA_PORTS.items():
        handler = make_stream_handler(cam)
        srv = HTTPServer(("0.0.0.0", port), handler)
        srv.socket.setsockopt(6, 1, 1)  # TCP_NODELAY for lower latency
        t = threading.Thread(target=srv.serve_forever, daemon=True, name=f"http-{cam}")
        t.start()
        log.info(f"Stream server {cam} → :{port}")

    api_srv = HTTPServer(("0.0.0.0", API_PORT), APIHandler)
    log.info(f"API server → :{API_PORT}")
    log.info("=" * 60)
    log.info("  SOURCE  →  http://localhost:8081/live.m3u8")
    log.info("  SINK    →  http://localhost:8082/live.m3u8")
    log.info("  HQ      →  http://localhost:8083/live.m3u8")
    log.info("  API     →  http://localhost:8080")
    log.info("  Player  →  http://localhost:3000  (run npm run dev)")
    log.info("=" * 60)
    log.info("All servers running. Ctrl-C to stop.")
    api_srv.serve_forever()


if __name__ == "__main__":
    main()
