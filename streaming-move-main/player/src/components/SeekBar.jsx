import { useRef, useCallback, useState, useEffect } from "react"

function toFraction(t, start, end) {
  if (end <= start) return 0
  return Math.max(0, Math.min(1, (t - start) / (end - start)))
}

export default function SeekBar({
  currentTime,
  liveEdge,
  bufferStart,
  bufferedEnd,
  segments,
  onSeek,
  events,
  activeCamera,
  activeEventId,
  onEventClick,
  onPrevEvent,
  onNextEvent,
  inReview,       // bool — suppress "LIVE" badge in review
}) {
  const trackRef  = useRef(null)
  const dragging  = useRef(false)
  const [tooltip, setTooltip] = useState(null)

  const segs      = segments ?? []
  const segsStart = segs.length > 0 ? segs[0].start : null
  const segsEnd   = segs.length > 0 ? segs[segs.length - 1].end : null

  const rangeStart =
    segsStart ?? bufferStart ?? (liveEdge != null ? liveEdge - 80 : 0)

  const rangeEnd = Math.max(
    segsEnd      ?? -Infinity,
    liveEdge     ?? -Infinity,
    currentTime,
  )

  // Keep rangeStart/End in a ref so drag handlers always see the latest value
  // without needing to be re-created (avoids stale-listener problem)
  const rangeRef = useRef({ start: rangeStart, end: rangeEnd })
  rangeRef.current = { start: rangeStart, end: rangeEnd }

  const onSeekRef = useRef(onSeek)
  onSeekRef.current = onSeek

  // Stable drag handler — created once, reads range from ref
  const seekFromClientX = useCallback((clientX) => {
    if (!trackRef.current) return
    const rect  = trackRef.current.getBoundingClientRect()
    const frac  = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const { start, end } = rangeRef.current
    onSeekRef.current(start + frac * (end - start))
  }, []) // stable — no deps

  // Register drag handlers once; read latest values through refs
  useEffect(() => {
    const onMove = (e) => { if (dragging.current) seekFromClientX(e.clientX) }
    const onUp   = ()  => { dragging.current = false }
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup",   onUp)
    return () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup",   onUp)
    }
  }, [seekFromClientX]) // seekFromClientX is stable → runs once

  const onMouseDown = (e) => {
    dragging.current = true
    seekFromClientX(e.clientX)
  }

  const playedFrac   = toFraction(currentTime, rangeStart, rangeEnd)
  const bufferedFrac = toFraction(bufferedEnd ?? currentTime, rangeStart, rangeEnd)

  const visibleTicks = segs.filter(s => s.start > rangeStart && s.start < rangeEnd)

  const getEventTime = useCallback((ev) => {
    const absTime = ev.times?.[activeCamera]?.time
    if (absTime == null) return null
    if (!inReview) return absTime

    const seg = (segments || []).find(s => absTime >= s.originalStart && absTime <= s.originalStart + s.duration)
    if (seg) {
      const offset = absTime - seg.originalStart
      return seg.start + offset
    }
    return null
  }, [activeCamera, inReview, segments])

  const eventMarkers = (events || []).map(ev => ({
    ...ev,
    mappedTime: getEventTime(ev)
  })).filter(ev => ev.mappedTime != null && ev.mappedTime >= rangeStart && ev.mappedTime <= rangeEnd)

  const behind = liveEdge != null && currentTime != null
    ? Math.round(liveEdge - currentTime)
    : null

  // Tooltip events and active camera ref for the mouse-move handler
  const eventsRef      = useRef(events)
  const activeCamRef   = useRef(activeCamera)
  const liveEdgeRef    = useRef(liveEdge)
  eventsRef.current    = events
  activeCamRef.current = activeCamera
  liveEdgeRef.current  = liveEdge

  const handleTrackMouseMove = useCallback((e) => {
    if (!trackRef.current) return
    const rect  = trackRef.current.getBoundingClientRect()
    const frac  = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const { start, end } = rangeRef.current
    const t = start + frac * (end - start)

    const near = (eventsRef.current || []).reduce((best, ev) => {
      const absTime = ev.times?.[activeCamRef.current]?.time
      if (absTime == null) return best
      let et = absTime
      if (inReview) {
        const seg = (segments || []).find(s => absTime >= s.originalStart && absTime <= s.originalStart + s.duration)
        if (seg) {
          et = seg.start + (absTime - seg.originalStart)
        } else {
          return best
        }
      }
      const d = Math.abs(et - t)
      return d < (best?.d ?? Infinity) ? { ev, d } : best
    }, null)

    if (near && near.d < 3) {
      setTooltip({ x: e.clientX - rect.left, label: `Shot #${near.ev.shot_id} (${near.ev.bounce_x ? 'Landing x=' + near.ev.bounce_x.toFixed(1) : 'Bounce'})` })
    } else {
      const le = liveEdgeRef.current
      setTooltip({ x: e.clientX - rect.left, label: formatOffset(t - (le ?? end)) })
    }
  }, [inReview, segments])

  const handleTrackMouseLeave = () => setTooltip(null)

  // Live/DVR label
  const liveLabel = (() => {
    if (inReview) return "REVIEW"
    if (behind === null || behind <= 1) return "LIVE"
    return `−${behind}s`
  })()
  const liveLabelColor = inReview ? "rgba(245,166,35,0.5)" : "var(--amber)"

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>

      {/* label row */}
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "center",
        fontSize: "10px", fontFamily: "var(--condensed)",
        letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--muted)",
      }}>
        <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
          <span>DVR Window</span>
          {events && events.length > 0 && (
            <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
              <button onClick={onPrevEvent} title="Previous event (←)" style={navBtnStyle}>◀</button>
              <span style={{ color: "rgba(255,255,255,0.3)" }}>
                {eventMarkers.length} events
              </span>
              <button onClick={onNextEvent} title="Next event (→)" style={navBtnStyle}>▶</button>
            </div>
          )}
        </div>
        <span style={{ fontFamily: "var(--mono)", fontSize: "11px", color: liveLabelColor }}>
          {liveLabel}
        </span>
      </div>

      {/* track */}
      <div
        ref={trackRef}
        onMouseDown={onMouseDown}
        onMouseMove={handleTrackMouseMove}
        onMouseLeave={handleTrackMouseLeave}
        style={{
          position: "relative", height: "24px",
          cursor: "col-resize",
          display: "flex", alignItems: "center",
        }}
      >
        {/* rail */}
        <div style={{
          position: "absolute", left: 0, right: 0,
          height: "3px", background: "rgba(255,255,255,0.07)",
          borderRadius: "2px",
        }}>
          <div style={{
            position: "absolute", left: 0,
            width: `${bufferedFrac * 100}%`,
            height: "100%", background: "rgba(245,166,35,0.22)",
          }} />
          <div style={{
            position: "absolute", left: 0,
            width: `${playedFrac * 100}%`,
            height: "100%", background: "var(--amber)",
          }} />
        </div>

        {/* segment boundary ticks */}
        {visibleTicks.map((seg, i) => (
          <div key={i} style={{
            position: "absolute",
            left: `${toFraction(seg.start, rangeStart, rangeEnd) * 100}%`,
            width: "1px", height: "10px",
            background: "rgba(255,255,255,0.12)",
            transform: "translateX(-0.5px)",
            pointerEvents: "none",
          }} />
        ))}

        {/* event markers */}
        {eventMarkers.map(ev => {
          const t    = ev.mappedTime
          const frac = toFraction(t, rangeStart, rangeEnd)
          const isAct = String(ev.shot_id) === String(activeEventId)
          return (
            <div
              key={ev.shot_id}
              onClick={(e) => { e.stopPropagation(); onEventClick?.(ev) }}
              title={`Shot #${ev.shot_id}`}
              style={{
                position: "absolute",
                left:      `${frac * 100}%`,
                transform: "translateX(-50%)",
                bottom:    "2px",
                width:     isAct ? "11px" : "7px",
                height:    isAct ? "11px" : "7px",
                borderRadius: "50%",
                background:   isAct ? "#ff4d4d" : "rgba(255,77,77,0.65)",
                border:       isAct ? "2px solid #ff9999" : "1px solid rgba(255,100,100,0.4)",
                boxShadow:    isAct ? "0 0 8px #ff4d4dcc" : "none",
                cursor:       "pointer",
                zIndex:       10,
                transition:   "all 0.15s ease",
              }}
            />
          )
        })}

        {/* playhead thumb */}
        <div style={{
          position: "absolute", left: `${playedFrac * 100}%`,
          transform: "translateX(-50%)",
          width: "12px", height: "12px", borderRadius: "50%",
          background: "var(--amber)",
          boxShadow: "0 0 0 3px rgba(245,166,35,0.25)",
          pointerEvents: "none", zIndex: 11,
        }} />

        {/* live edge marker */}
        {!inReview && (
          <div style={{
            position: "absolute", right: 0,
            width: "2px", height: "14px",
            background: "var(--red)", borderRadius: "1px",
            opacity: 0.8, pointerEvents: "none",
          }} />
        )}

        {/* hover tooltip */}
        {tooltip && (
          <div style={{
            position: "absolute",
            left: Math.min(tooltip.x, (trackRef.current?.offsetWidth ?? 300) - 60),
            bottom: "26px",
            background: "rgba(0,0,0,0.88)",
            border: "1px solid rgba(255,255,255,0.12)",
            borderRadius: "4px",
            padding: "3px 8px",
            fontSize: "10px",
            fontFamily: "var(--mono)",
            color: "rgba(255,255,255,0.75)",
            pointerEvents: "none",
            whiteSpace: "nowrap",
            zIndex: 20,
          }}>
            {tooltip.label}
          </div>
        )}
      </div>

      {/* time ruler */}
      <div style={{
        position: "relative", height: "12px",
        fontSize: "9px", fontFamily: "var(--mono)", color: "var(--muted)",
      }}>
        <span style={{ position: "absolute", left: 0 }}>
          {formatOffset(rangeStart - (liveEdge ?? rangeStart))}
        </span>
        <span style={{
          position: "absolute", right: 0,
          color: inReview ? "rgba(245,166,35,0.5)" : "var(--red)", opacity: 0.7,
        }}>
          {inReview ? "END" : "EDGE"}
        </span>
      </div>
    </div>
  )
}

const navBtnStyle = {
  background:  "rgba(255,255,255,0.06)",
  border:      "1px solid rgba(255,255,255,0.1)",
  color:       "rgba(255,255,255,0.5)",
  borderRadius:"3px",
  padding:     "1px 6px",
  cursor:      "pointer",
  fontSize:    "9px",
  fontFamily:  "inherit",
}

function formatOffset(seconds) {
  const s = Math.round(Math.abs(seconds))
  return seconds < -1 ? `−${s}s` : "0s"
}
