import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'

// StrictMode disabled: it double-invokes effects which would create 6 HLS instances
// in dev and is not needed since we guard with hlsRefs.current[id]?.destroy()
ReactDOM.createRoot(document.getElementById('root')).render(<App />)
