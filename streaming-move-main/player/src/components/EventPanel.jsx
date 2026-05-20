import { useRef, useEffect, useState, useCallback } from "react"

const API = "http://localhost:8080"

const CAM_COLORS = { source: "#f5a623", sink: "#4fc3f7", hq: "#81c784" }
const CAMERAS    = ["source", "sink", "hq"]

function ClipPlayer({ camera, event, onVideoRef, onPlayStateChange }) {
  const [error, setError] = useState(false)
  const fname = event?.clips?.[camera]

  useEffect(() => {
    setError(false)
  }, [event?.shot_id, camera])

  if (!fname) {
    return (
      <div style={{
        flex: 1, background: "rgba(255,255,255,0.02)",
        borderRadius: "6px", display: "flex",
        flexDirection: "column",
        alignItems: "center", justifyContent: "center",
        border: "1px solid rgba(255,255,255,0.05)",
        height: "150px",
        gap: "8px",
      }}>
        <span style={{
          fontFamily: "var(--condensed)", fontSize: "10px",
          letterSpacing: "0.15em", textTransform: "uppercase",
          color: CAM_COLORS[camera],
        }}>{camera}</span>
        <span style={{ fontSize: "11px", color: "rgba(255,255,255,0.2)", fontFamily: "var(--mono)" }}>
          no clip available
        </span>
      </div>
    )
  }

  const src = `${API}/clips?camera=${camera}&file=${fname}`

  return (
    <div style={{
      flex: 1,
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    }}>
      <div style={{
        display: "flex", alignItems: "center", justifyBetween: "space-between",
        fontFamily: "var(--condensed)", fontSize: "10px",
        letterSpacing: "0.15em", textTransform: "uppercase",
        color: CAM_COLORS[camera],
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span style={{
            width: "6px", height: "6px", borderRadius: "50%",
            background: CAM_COLORS[camera], flexShrink: 0,
            boxShadow: `0 0 6px ${CAM_COLORS[camera]}88`,
          }} />
          {camera}
        </div>
      </div>

      {error ? (
        <div style={{
          flex: 1, background: "rgba(255,255,255,0.02)", borderRadius: "6px",
          display: "flex", alignItems: "center", justifyContent: "center",
          border: "1px solid rgba(255,0,0,0.1)", height: "150px",
        }}>
          <span style={{ fontSize: "11px", color: "rgba(255,80,80,0.4)", fontFamily: "var(--mono)" }}>
            clip load error
          </span>
        </div>
      ) : (
        <video
          ref={(el) => onVideoRef(camera, el)}
          src={src}
          muted
          loop
          playsInline
          onError={() => setError(true)}
          onPlay={() => onPlayStateChange(camera, true)}
          onPause={() => onPlayStateChange(camera, false)}
          style={{
            width: "100%", height: "140px", objectFit: "cover",
            borderRadius: "6px", background: "#000",
            border: `1px solid ${CAM_COLORS[camera]}22`,
            outline: "none", display: "block",
            boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
          }}
        />
      )}
    </div>
  )
}

export default function EventPanel({ event, onClose, onSeekTo }) {
  const videoRefs = useRef({})
  const [isPlaying, setIsPlaying] = useState(false)
  const [progress, setProgress] = useState(0)

  if (!event) return null

  const hasCoords = event.bounce_x != null && event.bounce_y != null

  const onVideoRef = (camera, el) => {
    if (el) {
      videoRefs.current[camera] = el
    } else {
      delete videoRefs.current[camera]
    }
  }

  const handlePlayStateChange = () => {
    // Check if any of the active video players are playing
    const playing = Object.values(videoRefs.current).some(v => !v.paused)
    setIsPlaying(playing)
  }

  const toggleAll = () => {
    const nextState = !isPlaying
    Object.values(videoRefs.current).forEach(video => {
      if (nextState) {
        video.play().catch(() => {})
      } else {
        video.pause()
      }
    })
    setIsPlaying(nextState)
  }

  const resetAll = () => {
    Object.values(videoRefs.current).forEach(video => {
      video.currentTime = 0
      video.pause()
    })
    setIsPlaying(false)
    setProgress(0)
  }

  // Update progress bar
  useEffect(() => {
    let active = true
    const update = () => {
      const v = Object.values(videoRefs.current)[0]
      if (v && v.duration) {
        setProgress((v.currentTime / v.duration) * 100)
      }
      if (active) requestAnimationFrame(update)
    }
    requestAnimationFrame(update)
    return () => { active = false }
  }, [])

  // Sync seek if user clicks progress bar
  const handleProgressClick = (e) => {
    if (!e.currentTarget) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pct = (e.clientX - rect.left) / rect.width
    Object.values(videoRefs.current).forEach(video => {
      if (video.duration) {
        video.currentTime = pct * video.duration
      }
    })
  }

  // Court mapping coordinates: x spans roughly [-3.5, 3.5] and y spans roughly [0, 11]
  const courtWidth = 140
  const courtHeight = 90
  const mappedX = hasCoords ? (courtWidth / 2) + (event.bounce_x / 4.0) * (courtWidth / 2 - 10) : 0
  const mappedY = hasCoords ? courtHeight - (event.bounce_y / 11.8) * (courtHeight - 20) - 10 : 0

  return (
    <div style={{
      position: "relative",
      background: "var(--gradient-panel)",
      borderTop: "1px solid var(--border)",
      padding: "16px 20px 20px",
      display: "flex",
      flexDirection: "column",
      gap: "14px",
      animation: "slide-up 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
      boxShadow: "0 -8px 32px rgba(0,0,0,0.6)",
      zIndex: 100,
    }}>
      {/* progress bar */}
      <div 
        onClick={handleProgressClick}
        style={{
          height: "4px",
          background: "var(--muted-2)",
          borderRadius: "2px",
          cursor: "pointer",
          position: "relative",
          overflow: "hidden",
          marginTop: "-16px",
          marginBottom: "8px",
          marginLeft: "-20px",
          marginRight: "-20px",
        }}
      >
        <div style={{
          width: `${progress}%`,
          height: "100%",
          background: "var(--amber)",
          transition: "width 0.1s linear",
        }} />
      </div>

      {/* header */}
      <div style={{
        display: "flex", alignItems: "center",
        justifyContent: "space-between",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
          <span className="font-condensed" style={{
            fontSize: "13px",
            letterSpacing: "0.2em",
            color: "var(--amber)",
            textTransform: "uppercase",
            fontWeight: 600,
          }}>
            ◉ Event #{event.shot_id} — Bounce Inspection
          </span>

          <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
            <button 
              onClick={toggleAll}
              style={{
                background: "var(--amber-dim)",
                border: "1px solid var(--amber)",
                borderRadius: "4px",
                color: "var(--amber)",
                fontFamily: "var(--condensed)",
                fontSize: "10px",
                padding: "2px 8px",
                cursor: "pointer",
                textTransform: "uppercase",
                letterSpacing: "0.1em",
              }}
            >
              {isPlaying ? "Pause Sync" : "Play Sync"}
            </button>
            <button 
              onClick={resetAll}
              style={{
                background: "rgba(255,255,255,0.05)",
                border: "1px solid rgba(255,255,255,0.1)",
                borderRadius: "4px",
                color: "var(--white)",
                fontFamily: "var(--condensed)",
                fontSize: "10px",
                padding: "2px 8px",
                cursor: "pointer",
                textTransform: "uppercase",
                letterSpacing: "0.1em",
                opacity: 0.7,
              }}
            >
              Reset
            </button>
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {/* seek buttons per camera */}
          {CAMERAS.map(cam => {
            const t = event.times?.[cam]?.time
            if (t == null) return null
            return (
              <button
                key={cam}
                onClick={() => onSeekTo?.(cam, t)}
                title={`Jump to bounce in ${cam} (${t.toFixed(1)}s)`}
                style={{
                  padding: "3px 10px", borderRadius: "4px",
                  border: `1px solid ${CAM_COLORS[cam]}44`,
                  background: `${CAM_COLORS[cam]}11`,
                  color: CAM_COLORS[cam],
                  fontSize: "9px", fontFamily: "var(--condensed)",
                  letterSpacing: "0.12em", textTransform: "uppercase",
                  cursor: "pointer",
                  transition: "all 0.2s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = `${CAM_COLORS[cam]}33`
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = `${CAM_COLORS[cam]}11`
                }}
              >
                ↗ {cam}
              </button>
            )
          })}

          <button
            onClick={onClose}
            style={{
              width: "24px", height: "24px", borderRadius: "4px",
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.1)",
              color: "rgba(255,255,255,0.6)", cursor: "pointer",
              fontSize: "14px", display: "flex",
              alignItems: "center", justifyContent: "center",
              transition: "all 0.2s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = "#fff"
              e.currentTarget.style.background = "rgba(255,255,255,0.12)"
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = "rgba(255,255,255,0.6)"
              e.currentTarget.style.background = "rgba(255,255,255,0.06)"
            }}
          >
            ×
          </button>
        </div>
      </div>

      {/* content row: 3 players + mini tennis court diagram */}
      <div style={{ display: "flex", gap: "16px", flex: 1, minHeight: 0 }}>
        {/* 3 clip players */}
        <div style={{ display: "flex", gap: "12px", flex: 1 }}>
          {CAMERAS.map(cam => (
            <ClipPlayer 
              key={cam} 
              camera={cam} 
              event={event} 
              onVideoRef={onVideoRef}
              onPlayStateChange={handlePlayStateChange}
            />
          ))}
        </div>

        {/* Mini landing tracking map */}
        {hasCoords && (
          <div style={{
            width: "160px",
            background: "rgba(0,0,0,0.4)",
            border: "1px solid var(--border)",
            borderRadius: "6px",
            padding: "8px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "8px",
          }}>
            <span className="font-condensed" style={{ fontSize: "9px", color: "var(--muted)", letterSpacing: "0.1em" }}>
              BOUNCE TRACK (2D)
            </span>
            <div style={{
              width: `${courtWidth}px`,
              height: `${courtHeight}px`,
              background: "#1e3c20",
              border: "1.5px solid #fff",
              position: "relative",
              borderRadius: "4px",
              boxShadow: "inset 0 0 12px rgba(0,0,0,0.6)",
              overflow: "hidden",
            }}>
              {/* court lines */}
              {/* net (horizontal line in middle) */}
              <div style={{
                position: "absolute", top: `${courtHeight / 2}px`, left: 0, right: 0,
                height: "1px", background: "rgba(255,255,255,0.8)",
                borderTop: "1px dashed rgba(255,255,255,0.4)",
              }} />
              {/* singles side lines */}
              <div style={{
                position: "absolute", top: 0, bottom: 0, left: "12px",
                width: "1px", background: "rgba(255,255,255,0.5)",
              }} />
              <div style={{
                position: "absolute", top: 0, bottom: 0, right: "12px",
                width: "1px", background: "rgba(255,255,255,0.5)",
              }} />
              {/* service boxes */}
              <div style={{
                position: "absolute", top: `${courtHeight * 0.25}px`, left: "12px", right: "12px",
                height: "1px", background: "rgba(255,255,255,0.5)",
              }} />
              <div style={{
                position: "absolute", top: `${courtHeight * 0.75}px`, left: "12px", right: "12px",
                height: "1px", background: "rgba(255,255,255,0.5)",
              }} />
              {/* center service line */}
              <div style={{
                position: "absolute", top: `${courtHeight * 0.25}px`, bottom: `${courtHeight * 0.25}px`, left: `${courtWidth / 2}px`,
                width: "1px", background: "rgba(255,255,255,0.5)",
              }} />

              {/* bounce landing point */}
              <div style={{
                position: "absolute",
                left: `${mappedX}px`,
                top: `${mappedY}px`,
                transform: "translate(-50%, -50%)",
                width: "10px",
                height: "10px",
                borderRadius: "50%",
                background: "var(--red)",
                border: "2px solid #fff",
                boxShadow: "0 0 10px var(--red)",
                zIndex: 10,
              }} />
            </div>
            <span className="font-mono" style={{ fontSize: "8px", color: "var(--white)", opacity: 0.8 }}>
              X: {event.bounce_x?.toFixed(2)} Y: {event.bounce_y?.toFixed(2)}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
