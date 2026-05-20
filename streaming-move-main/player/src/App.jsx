import { useEffect, useRef, useState, useCallback } from "react"
import Hls from "hls.js"
import SeekBar from "./components/SeekBar.jsx"
import CameraSelector, { CAMERAS } from "./components/CameraSelector.jsx"
import EventPanel from "./components/EventPanel.jsx"
import LiveBadge from "./components/LiveBadge.jsx"

const API           = "http://localhost:8080"
const REVIEW_BUFFER = 30

const LIVE_CONFIG = {
  backBufferLength:            600,
  maxBufferLength:             600,
  liveSyncDurationCount:        3,
  liveMaxLatencyDurationCount:  6,
  enableWorker:                true,
  lowLatencyMode:              false,
}
const REVIEW_CONFIG = {
  enableWorker:     true,
  maxBufferLength:  60,
  backBufferLength: 60,
}

function buildVOD(segments, blobUrls) {
  const lines = [
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:6",
    "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD",
  ]
  segments.forEach((s, i) => {
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`)
    lines.push(blobUrls[i])
  })
  lines.push("#EXT-X-ENDLIST")
  return lines.join("\n")
}

export default function App() {
  // ── Refs (never cause re-renders, always current value) ───────────────────
  const videoRefs    = useRef({})   // cam -> <video> DOM node
  const hlsRefs      = useRef({})   // cam -> Hls instance
  const rollingBufs  = useRef({})   // cam -> [{sn, originalStart, duration, bytes}]
  const blobUrlsRef  = useRef({})   // cam -> [blob urls to revoke on exit]
  const modeRef      = useRef("live")
  const activeCamRef = useRef("source")
  const streamUrlsRef = useRef(null) // mirror of streamUrls state, always current
  const rafRef       = useRef(null)
  const hoverTimer   = useRef(null)

  // ── State ─────────────────────────────────────────────────────────────────
  const [activeCam,     setActiveCam]     = useState("source")
  const [mode,          setMode]          = useState("live")
  const [streamUrls,    setStreamUrls]    = useState(null)
  const [events,        setEvents]        = useState([])
  const [activeEvent,   setActiveEvent]   = useState(null)
  const [showPanel,     setShowPanel]     = useState(false)
  const [bufferReady,   setBufferReady]   = useState({ source: false, sink: false, hq: false })
  const [liveSegsMap,   setLiveSegsMap]   = useState({ source: [], sink: [], hq: [] })
  const [reviewSegsMap, setReviewSegsMap] = useState({ source: [], sink: [], hq: [] })
  const [liveEdge,      setLiveEdge]      = useState(null)
  const [currentTime,   setCurrentTime]   = useState(0)
  const [bufferedEnd,   setBufferedEnd]   = useState(null)
  const [isPaused,      setIsPaused]      = useState(false)
  const [connected,     setConnected]     = useState(false)
  const [showControls,  setShowControls]  = useState(true)
  const [reviewError,   setReviewError]   = useState(null)  // "not enough buffer" etc.
  // Buffer count display — driven by a counter state so RAF can trigger updates
  const [bufCounts,     setBufCounts]     = useState({ source: 0, sink: 0, hq: 0 })

  // ── Helpers ───────────────────────────────────────────────────────────────
  const setModeBoth   = (m) => { modeRef.current   = m; setMode(m) }
  const setActiveBoth = (c) => { activeCamRef.current = c; setActiveCam(c) }

  // Visibility: only the active video is displayed. We set display directly on
  // the DOM nodes (not via React state) to avoid a render cycle on every switch.
  // React's initial render sets display via the style prop; after that we own it.
  const applyVisibility = useCallback((active) => {
    CAMERAS.forEach(({ id }) => {
      const v = videoRefs.current[id]
      if (v) v.style.display = id === active ? "block" : "none"
    })
  }, [])

  // ── Fetch server config ───────────────────────────────────────────────────
  useEffect(() => {
    fetch(`${API}/cameras`)
      .then(r => r.json())
      .then(urls => {
        streamUrlsRef.current = urls
        setStreamUrls(urls)
      })
      .catch(() => {})

    fetch(`${API}/events`)
      .then(r => r.json())
      .then(setEvents)
      .catch(() => {})
  }, [])

  // ── Init all 3 HLS instances ──────────────────────────────────────────────
  // Uses streamUrlsRef (not the state closure) so exitReview can call it safely.
  const initAllLive = useCallback(() => {
    const urls = streamUrlsRef.current
    if (!urls) return

    setBufferReady({ source: false, sink: false, hq: false })

    CAMERAS.forEach(({ id }) => {
      const video = videoRefs.current[id]
      if (!video) return

      hlsRefs.current[id]?.destroy()
      rollingBufs.current[id] = rollingBufs.current[id] ?? []

      const hls = new Hls(LIVE_CONFIG)
      hlsRefs.current[id] = hls
      hls.loadSource(urls[id])
      hls.attachMedia(video)

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {})
        setBufferReady(prev => ({ ...prev, [id]: true }))
        if (id === activeCamRef.current) setConnected(true)
      })

      hls.on(Hls.Events.FRAG_LOADED, (_, data) => {
        const payload = data.payload
        if (!payload?.byteLength) return

        const entry = {
          sn:            data.frag.sn,
          originalStart: data.frag.start,
          duration:      data.frag.duration,
          bytes:         payload.slice(0),
        }
        const buf  = rollingBufs.current[id] ?? []
        const next = [...buf, entry].slice(-REVIEW_BUFFER)
        rollingBufs.current[id] = next

        // Update seekbar metadata for this camera
        setLiveSegsMap(prev => ({
          ...prev,
          [id]: next.map(s => ({
            sn:    s.sn,
            start: s.originalStart,
            end:   s.originalStart + s.duration,
          })),
        }))
      })

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) console.error(`[hls:${id}]`, data.type, data.details)
      })
    })

    applyVisibility(activeCamRef.current)
    setModeBoth("live")
  }, [applyVisibility]) // no streamUrls dep — uses ref

  // Trigger initAllLive once URLs arrive
  useEffect(() => {
    if (streamUrls) initAllLive()
  }, [streamUrls, initAllLive])

  // ── RAF tick ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const tick = () => {
      const cam   = activeCamRef.current
      const video = videoRefs.current[cam]
      const hls   = hlsRefs.current[cam]

      if (video) {
        setCurrentTime(video.currentTime)
        setIsPaused(video.paused)
        if (video.buffered.length > 0)
          setBufferedEnd(video.buffered.end(video.buffered.length - 1))
      }
      if (modeRef.current === "live" && hls?.liveSyncPosition != null) {
        const sp = hls.liveSyncPosition
        if (Number.isFinite(sp)) setLiveEdge(sp)
      }

      // Update buffer counts from refs (not state) so they reflect reality
      setBufCounts({
        source: (rollingBufs.current.source ?? []).length,
        sink:   (rollingBufs.current.sink   ?? []).length,
        hq:     (rollingBufs.current.hq     ?? []).length,
      })

      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, []) // run once, reads from refs
  // ── Review Mode Time Alignment Helpers ─────────────────────────────────────
  const alignReviewTime = useCallback((fromCam, targetCam, time) => {
    const fromSegs = reviewSegsMap[fromCam] || []
    const targetSegs = reviewSegsMap[targetCam] || []
    if (fromSegs.length === 0 || targetSegs.length === 0) return time

    // Find segment containing current time in fromCam
    const seg = fromSegs.find(s => time >= s.start && time <= s.end) || fromSegs[fromSegs.length - 1]
    if (!seg) return time

    const offset = time - seg.start
    // Find matching segment sequence number in targetCam
    const targetSeg = targetSegs.find(s => s.sn === seg.sn)
    if (targetSeg) {
      return targetSeg.start + offset
    }

    // Fallback: proportional scaling
    const fromDuration = fromSegs[fromSegs.length - 1].end
    const targetDuration = targetSegs[targetSegs.length - 1].end
    if (fromDuration > 0) {
      return (time / fromDuration) * targetDuration
    }
    return time
  }, [reviewSegsMap])

  const getReviewTimeForEvent = useCallback((cam, event) => {
    const absTime = event.times?.[cam]?.time
    if (absTime == null) return null
    const segs = reviewSegsMap[cam] || []
    const snap = rollingBufs.current[cam] || []

    const idx = snap.findIndex(s => absTime >= s.originalStart && absTime <= s.originalStart + s.duration)
    if (idx !== -1 && idx < segs.length) {
      const offset = absTime - snap[idx].originalStart
      return segs[idx].start + offset
    }
    return null
  }, [reviewSegsMap])

  // ── Camera switching ──────────────────────────────────────────────────────
  const switchCamera = useCallback(async (nextCam) => {
    if (nextCam === activeCamRef.current) return

    const prevCam   = activeCamRef.current
    const prevVideo = videoRefs.current[prevCam]
    const nextVideo = videoRefs.current[nextCam]
    if (!nextVideo) return

    const prevTime  = prevVideo?.currentTime ?? 0
    const wasPlaying = prevVideo ? !prevVideo.paused : false

    if (modeRef.current === "review") {
      // In review mode, align based on VOD segment boundaries without network sync API
      const targetTime = alignReviewTime(prevCam, nextCam, prevTime)
      if (targetTime != null && Number.isFinite(targetTime)) {
        nextVideo.currentTime = targetTime
      }
    } else {
      // Sync-seek the target camera using the API in live/DVR mode
      try {
        const res = await fetch(
          `${API}/sync_time?from_camera=${prevCam}&time=${prevTime.toFixed(3)}`
        )
        if (res.ok) {
          const sync       = await res.json()
          const targetTime = sync[nextCam]?.time
          if (targetTime != null && Number.isFinite(targetTime)) {
            nextVideo.currentTime = targetTime
          }
        }
      } catch (_) {
        nextVideo.currentTime = prevTime
      }
    }

    // Swap visibility
    setActiveBoth(nextCam)
    applyVisibility(nextCam)

    if (wasPlaying) nextVideo.play().catch(() => {})
  }, [applyVisibility, alignReviewTime])

  // ── Review mode ───────────────────────────────────────────────────────────
  const enterReview = useCallback(() => {
    const newReviewSegs = {}
    const allBlobUrls   = {}

    const ok = CAMERAS.every(({ id }) => {
      const snap = (rollingBufs.current[id] ?? []).slice()
      if (snap.length === 0) return false

      const fragUrls = snap.map(s =>
        URL.createObjectURL(new Blob([s.bytes], { type: "video/mp2t" }))
      )
      const m3u8    = buildVOD(snap, fragUrls)
      const m3u8Url = URL.createObjectURL(
        new Blob([m3u8], { type: "application/vnd.apple.mpegurl" })
      )
      allBlobUrls[id]          = [...fragUrls, m3u8Url]
      blobUrlsRef.current[id]  = allBlobUrls[id]

      let t = 0
      newReviewSegs[id] = snap.map(s => {
        const seg = { sn: s.sn, start: t, end: t + s.duration, duration: s.duration, originalStart: s.originalStart }
        t += s.duration
        return seg
      })
      return true
    })

    if (!ok) {
      setReviewError("Not enough buffered — wait a few seconds and try again")
      setTimeout(() => setReviewError(null), 3500)
      return
    }
    setReviewError(null)

    // Tear down all live HLS connections
    CAMERAS.forEach(({ id }) => {
      hlsRefs.current[id]?.destroy()
      hlsRefs.current[id] = null
    })
    setLiveEdge(null)
    setBufferedEnd(null)
    setModeBoth("review")
    setReviewSegsMap(newReviewSegs)

    // Spin up review HLS from local blobs
    CAMERAS.forEach(({ id }) => {
      const video  = videoRefs.current[id]
      if (!video) return

      const hls     = new Hls(REVIEW_CONFIG)
      hlsRefs.current[id] = hls
      const m3u8Url = allBlobUrls[id][allBlobUrls[id].length - 1]
      hls.loadSource(m3u8Url)
      hls.attachMedia(video)

      hls.once(Hls.Events.MANIFEST_PARSED, () => {
        video.currentTime = 0
      })
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) console.error(`[review:${id}]`, data)
      })
    })

    videoRefs.current[activeCamRef.current]?.pause()
  }, [])

  const exitReview = useCallback(() => {
    CAMERAS.forEach(({ id }) => {
      hlsRefs.current[id]?.destroy()
      hlsRefs.current[id] = null
      ;(blobUrlsRef.current[id] ?? []).forEach(URL.revokeObjectURL)
      blobUrlsRef.current[id]  = []
      rollingBufs.current[id]  = []
    })
    setReviewSegsMap({ source: [], sink: [], hq: [] })
    setLiveSegsMap({ source: [], sink: [], hq: [] })
    setConnected(false)
    initAllLive()
  }, [initAllLive])

  // ── Keyboard shortcuts ────────────────────────────────────────────────────
  const prevEventRef = useRef(null)
  const nextEventRef = useRef(null)
  const toggleRef    = useRef(null)

  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return
      if (e.key === "ArrowLeft")  prevEventRef.current?.()
      if (e.key === "ArrowRight") nextEventRef.current?.()
      if (e.key === " ")          { e.preventDefault(); toggleRef.current?.() }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // ── Event navigation ──────────────────────────────────────────────────────
  const sortedEventsRef = useRef([])
  useEffect(() => {
    sortedEventsRef.current = events
      .filter(ev => ev.times?.[activeCamRef.current]?.time != null)
      .sort((a, b) => a.times[activeCamRef.current].time - b.times[activeCamRef.current].time)
  }, [events, activeCam])

  const handleEventClick = useCallback((ev) => {
    setActiveEvent(ev)
    setShowPanel(true)
    
    // Seek all cameras to the event simultaneously
    CAMERAS.forEach(({ id }) => {
      const v = videoRefs.current[id]
      if (!v) return

      if (modeRef.current === "review") {
        const t = getReviewTimeForEvent(id, ev)
        if (t != null && Number.isFinite(t)) {
          v.currentTime = t
        }
      } else {
        const t = ev.times?.[id]?.time
        if (t != null && Number.isFinite(t)) {
          v.currentTime = t
        }
      }
    })
  }, [getReviewTimeForEvent])

  const handlePrevEvent = useCallback(() => {
    const t    = videoRefs.current[activeCamRef.current]?.currentTime ?? 0
    const segs = sortedEventsRef.current
    const prev = [...segs].reverse().find(ev => {
      if (modeRef.current === "review") {
        const et = getReviewTimeForEvent(activeCamRef.current, ev)
        return et != null && et < t - 0.5
      } else {
        const et = ev.times?.[activeCamRef.current]?.time
        return et != null && et < t - 0.5
      }
    })
    if (prev) handleEventClick(prev)
  }, [handleEventClick, getReviewTimeForEvent])

  const handleNextEvent = useCallback(() => {
    const t    = videoRefs.current[activeCamRef.current]?.currentTime ?? 0
    const segs = sortedEventsRef.current
    const next = segs.find(ev => {
      if (modeRef.current === "review") {
        const et = getReviewTimeForEvent(activeCamRef.current, ev)
        return et != null && et > t + 0.5
      } else {
        const et = ev.times?.[activeCamRef.current]?.time
        return et != null && et > t + 0.5
      }
    })
    if (next) handleEventClick(next)
  }, [handleEventClick, getReviewTimeForEvent])

  prevEventRef.current = handlePrevEvent
  nextEventRef.current = handleNextEvent
  toggleRef.current    = () => {
    const v = videoRefs.current[activeCamRef.current]
    if (v) v.paused ? v.play().catch(() => {}) : v.pause()
  }

  // ── Seek handlers ─────────────────────────────────────────────────────────
  const handleSeek = useCallback((t) => {
    const v = videoRefs.current[activeCamRef.current]
    if (v) v.currentTime = t
  }, [])

  const handleSeekTo = useCallback(async (cam, time) => {
    if (cam !== activeCamRef.current) {
      await switchCamera(cam)
    }
    const v = videoRefs.current[cam]
    if (v) {
      v.currentTime = time
      v.play().catch(() => {})
    }
  }, [switchCamera])

  const handleGoLive = useCallback(() => {
    if (modeRef.current === "review") {
      exitReview()
      return
    }
    const v   = videoRefs.current[activeCamRef.current]
    const hls = hlsRefs.current[activeCamRef.current]
    if (!v || !hls) return
    const sp = hls.liveSyncPosition
    if (Number.isFinite(sp)) v.currentTime = sp
    v.play().catch(() => {})
  }, [exitReview])


  // ── Hover controls ────────────────────────────────────────────────────────
  const showControlsNow = () => {
    clearTimeout(hoverTimer.current)
    setShowControls(true)
  }
  const scheduleHide = () => {
    hoverTimer.current = setTimeout(() => setShowControls(false), 2500)
  }

  // ── Derived display values ─────────────────────────────────────────────────
  const inReview   = mode === "review"
  const segsForBar = inReview
    ? (reviewSegsMap[activeCam] ?? [])
    : (liveSegsMap[activeCam]   ?? [])
  const reviewEnd  = segsForBar.length > 0 ? segsForBar[segsForBar.length - 1].end : null
  const isLive     = !inReview && liveEdge != null && currentTime >= liveEdge - 2

  const sortedEvents = events
    .filter(ev => ev.times?.[activeCam]?.time != null)
    .sort((a, b) => a.times[activeCam].time - b.times[activeCam].time)

  const activeCamColor = CAMERAS.find(c => c.id === activeCam)?.color ?? "#f5a623"

  return (
    <div style={{
      display: "flex", flexDirection: "column",
      height: "100vh", background: "var(--bg)", overflow: "hidden",
    }}>

      {/* ── HEADER ─────────────────────────────────────────────────────────── */}
      <header style={{
        display: "flex", alignItems: "center",
        justifyContent: "space-between",
        padding: "10px 20px",
        borderBottom: "1px solid var(--border)",
        flexShrink: 0,
        gap: "16px",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <span style={{
            fontFamily: "var(--condensed)", fontSize: "13px",
            letterSpacing: "0.2em", color: "var(--muted)", textTransform: "uppercase",
          }}>
            TriCam Review
          </span>
          <span style={{ color: "var(--border)" }}>／</span>
          {streamUrls && (
            <CameraSelector
              active={activeCam}
              onSwitch={switchCamera}
              bufferReady={bufferReady}
            />
          )}
        </div>

        <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
          {inReview && (
            <span style={{
              fontFamily: "var(--condensed)", fontSize: "10px",
              letterSpacing: "0.2em", color: "var(--amber)",
              textTransform: "uppercase",
              border: "1px solid rgba(245,166,35,0.3)",
              borderRadius: "4px", padding: "3px 10px",
            }}>
              ◉ Replay Mode
            </span>
          )}
          <button
            onClick={inReview ? exitReview : enterReview}
            style={{
              padding: "4px 14px", borderRadius: "4px", cursor: "pointer",
              border:      `1px solid ${inReview ? "var(--amber)" : "rgba(255,255,255,0.12)"}`,
              background:  inReview ? "rgba(245,166,35,0.12)" : "rgba(255,255,255,0.04)",
              color:       inReview ? "var(--amber)" : "rgba(255,255,255,0.5)",
              fontFamily:  "var(--condensed)", fontSize: "10px",
              letterSpacing: "0.15em", textTransform: "uppercase",
            }}
          >
            {inReview ? "Go Live" : "Review"}
          </button>
        </div>
      </header>

      {/* ── VIDEO AREA ─────────────────────────────────────────────────────── */}
      <div
        onMouseEnter={showControlsNow}
        onMouseLeave={scheduleHide}
        onMouseMove={() => { showControlsNow(); scheduleHide() }}
        onClick={() => {
          const v = videoRefs.current[activeCamRef.current]
          if (v) v.paused ? v.play().catch(() => {}) : v.pause()
        }}
        style={{
          flex: 1, minHeight: 0, position: "relative",
          background: "#000", cursor: "pointer",
          borderBottom: `2px solid ${activeCamColor}44`,
          transition: "border-color 0.3s ease",
        }}
      >
        {/* Three video elements, always mounted. Only active one is visible. */}
        {CAMERAS.map(({ id }) => (
          <video
            key={id}
            ref={el => { if (el) { videoRefs.current[id] = el } }}
            muted
            playsInline
            style={{
              position: "absolute", inset: 0,
              width: "100%", height: "100%",
              objectFit: "contain",
              // Initial display state; applyVisibility() takes over after mount
              display: id === "source" ? "block" : "none",
            }}
          />
        ))}

        {/* Connecting overlay */}
        {!connected && (
          <div style={{
            position: "absolute", inset: 0,
            display: "flex", flexDirection: "column",
            alignItems: "center", justifyContent: "center", gap: "14px",
            background: "rgba(8,8,8,0.93)",
            pointerEvents: "none",
          }}>
            <div style={{ display: "flex", gap: "7px" }}>
              {[0, 1, 2].map(i => (
                <div key={i} style={{
                  width: "7px", height: "7px", borderRadius: "50%",
                  background: "var(--amber)",
                  animation: `blink 1.2s ${i * 0.2}s ease-in-out infinite`,
                }} />
              ))}
            </div>
            <span style={{
              fontFamily: "var(--condensed)", letterSpacing: "0.2em",
              fontSize: "12px", color: "var(--muted)", textTransform: "uppercase",
            }}>
              Connecting to streams…
            </span>
            <style>{`
              @keyframes blink {
                0%,100%{opacity:.2;transform:scale(.8)}
                50%{opacity:1;transform:scale(1.2)}
              }
            `}</style>
          </div>
        )}

        {/* Paused play-button overlay */}
        {connected && isPaused && (
          <div style={{
            position: "absolute", inset: 0,
            display: "flex", alignItems: "center", justifyContent: "center",
            pointerEvents: "none",
          }}>
            <div style={{
              width: "56px", height: "56px", borderRadius: "50%",
              background: "rgba(0,0,0,0.55)",
              border: "2px solid rgba(255,255,255,0.25)",
              display: "flex", alignItems: "center", justifyContent: "center",
            }}>
              <span style={{ color: "white", fontSize: "22px", marginLeft: "4px" }}>▶</span>
            </div>
          </div>
        )}

        {/* Controls overlay — fades out when idle */}
        <div
          onClick={e => e.stopPropagation()}
          style={{
            position: "absolute", left: 0, right: 0, bottom: 0,
            padding: "36px 20px 16px",
            background: "linear-gradient(to top, rgba(0,0,0,0.9) 0%, transparent 100%)",
            opacity: showControls ? 1 : 0,
            transition: "opacity 0.3s ease",
            pointerEvents: showControls ? "auto" : "none",
          }}
        >
          {/* Top row: LIVE badge + buffer stats */}
          <div style={{
            display: "flex", alignItems: "center",
            justifyContent: "space-between", marginBottom: "10px",
          }}>
            <LiveBadge isLive={isLive && !isPaused} onClick={handleGoLive} />

            <div style={{
              display: "flex", gap: "16px",
              fontFamily: "var(--mono)", fontSize: "10px", color: "var(--muted)",
            }}>
              {CAMERAS.map(({ id, color }) => (
                <span key={id}>
                  <span style={{ color }}>{id[0].toUpperCase()}</span>
                  {" "}
                  <span style={{ color: "var(--amber)" }}>
                    {bufCounts[id]}/{REVIEW_BUFFER}
                  </span>
                </span>
              ))}
              {inReview && (
                <span style={{ color: "var(--amber)", letterSpacing: "0.1em" }}>
                  NO NET
                </span>
              )}
            </div>
          </div>

          {/* Seekbar */}
          {connected && (
            <SeekBar
              currentTime={currentTime}
              liveEdge={inReview ? reviewEnd : liveEdge}
              bufferStart={segsForBar[0]?.start ?? null}
              bufferedEnd={inReview ? reviewEnd : bufferedEnd}
              segments={segsForBar}
              onSeek={handleSeek}
              events={sortedEvents}
              activeCamera={activeCam}
              activeEventId={activeEvent?.shot_id}
              onEventClick={handleEventClick}
              onPrevEvent={handlePrevEvent}
              onNextEvent={handleNextEvent}
              inReview={inReview}
            />
          )}
        </div>
      </div>

      {/* Review error toast */}
      {reviewError && (
        <div style={{
          position: "fixed", bottom: "80px", left: "50%",
          transform: "translateX(-50%)",
          background: "rgba(255,48,48,0.92)",
          borderRadius: "6px", padding: "8px 18px",
          fontFamily: "var(--condensed)", fontSize: "12px",
          letterSpacing: "0.12em", color: "#fff",
          textTransform: "uppercase", zIndex: 999,
          pointerEvents: "none",
          boxShadow: "0 4px 20px rgba(0,0,0,0.5)",
        }}>
          {reviewError}
        </div>
      )}

      {/* ── EVENT PANEL ────────────────────────────────────────────────────── */}
      {showPanel && activeEvent && (
        <EventPanel
          event={activeEvent}
          onClose={() => setShowPanel(false)}
          onSeekTo={handleSeekTo}
        />
      )}
    </div>
  )
}
