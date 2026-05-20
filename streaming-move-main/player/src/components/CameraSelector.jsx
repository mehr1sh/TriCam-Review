const CAMERAS = [
  { id: "source", label: "SOURCE", color: "#f5a623" },
  { id: "sink",   label: "SINK",   color: "#4fc3f7" },
  { id: "hq",     label: "HQ",     color: "#81c784" },
]

export { CAMERAS }

export default function CameraSelector({ active, onSwitch, bufferReady }) {
  return (
    <div style={{
      display: "flex",
      gap: "6px",
      alignItems: "center",
    }}>
      {CAMERAS.map(cam => {
        const isActive = cam.id === active
        const ready    = bufferReady?.[cam.id] ?? false
        return (
          <button
            key={cam.id}
            onClick={() => onSwitch(cam.id)}
            title={ready ? `Switch to ${cam.label}` : `${cam.label} — buffering…`}
            style={{
              display:        "flex",
              alignItems:     "center",
              gap:            "7px",
              padding:        "5px 14px",
              borderRadius:   "5px",
              border:         `1px solid ${isActive ? cam.color : "rgba(255,255,255,0.12)"}`,
              background:     isActive ? `${cam.color}22` : "rgba(255,255,255,0.04)",
              cursor:         "pointer",
              transition:     "all 0.15s ease",
              fontFamily:     "var(--condensed)",
              fontSize:       "11px",
              letterSpacing:  "0.15em",
              color:          isActive ? cam.color : "rgba(255,255,255,0.5)",
              textTransform:  "uppercase",
            }}
          >
            {/* color dot with buffer indicator */}
            <span style={{
              width:        "7px",
              height:       "7px",
              borderRadius: "50%",
              background:   ready ? cam.color : "rgba(255,255,255,0.15)",
              boxShadow:    isActive ? `0 0 6px ${cam.color}99` : "none",
              flexShrink:   0,
              transition:   "background 0.3s",
            }} />
            {cam.label}
            {isActive && (
              <span style={{
                width:        "5px",
                height:       "5px",
                borderRadius: "50%",
                background:   cam.color,
                animation:    "pulse 1.4s ease-in-out infinite",
                flexShrink:   0,
              }} />
            )}
          </button>
        )
      })}
      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50%       { opacity: 0.4; transform: scale(0.7); }
        }
      `}</style>
    </div>
  )
}
