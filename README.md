# PeerMeet — Peer-to-Peer Video Conferencing

A production-ready, real-time video & audio conferencing application for exactly **two participants**, built with React, WebRTC (Simple Peer), and Socket.io.

> 🔒 **No media ever passes through the server.** Audio/video flows directly peer-to-peer via WebRTC. Socket.io is used exclusively for signaling.

---

## ✨ Features

| Feature | Description |
|---|---|
| 🎥 HD Video | Up to 1280×720 camera feed |
| 🎙️ Audio | With echo cancellation & noise suppression |
| 🔇 Mute/Unmute | Toggle microphone without stopping stream |
| 📷 Camera On/Off | Toggle camera without stopping stream |
| 🖥️ Screen Sharing | Share screen and switch back to camera seamlessly |
| ⏱️ Meeting Timer | Elapsed time shown once connected |
| 📋 Copy Meeting ID | One-click copy with toast feedback |
| 🔔 Toast Notifications | Join/leave/copy events |
| ⛶ Fullscreen | Per-video fullscreen toggle |
| 🛑 Room Limit | Max 2 participants enforced server-side |
| ⚡ Connection Status | Idle / Connecting / Waiting / Connected / Disconnected |
| 🚨 Error Handling | Camera denied, device not found, peer disconnected |

---

## 🏗️ Project Structure

```
video-conference/
├── client/                    # React + Vite frontend
│   ├── public/
│   │   └── favicon.svg
│   ├── src/
│   │   ├── components/
│   │   │   ├── Navbar.jsx         # Top bar with logo + timer
│   │   │   ├── VideoPlayer.jsx    # Video stream renderer with controls
│   │   │   ├── Controls.jsx       # Meeting control buttons
│   │   │   ├── WaitingScreen.jsx  # Pre-join waiting UI
│   │   │   ├── Loader.jsx         # Spinner component
│   │   │   ├── ErrorMessage.jsx   # Error display with actions
│   │   │   └── Toast.jsx          # Notification toasts
│   │   ├── context/
│   │   │   └── ToastContext.jsx   # Toast state management
│   │   ├── hooks/
│   │   │   ├── useMediaDevices.js # Camera/mic access + controls
│   │   │   ├── useWebRTC.js       # Simple Peer WebRTC lifecycle
│   │   │   └── useMeetingTimer.js # Elapsed time tracker
│   │   ├── pages/
│   │   │   ├── Home.jsx           # Landing page
│   │   │   └── MeetingRoom.jsx    # Main meeting view
│   │   ├── socket.js              # Socket.io client singleton
│   │   ├── App.jsx
│   │   ├── main.jsx
│   │   └── index.css             # Tailwind + glassmorphism styles
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js
│   ├── tailwind.config.js
│   ├── postcss.config.js
│   └── .env.example
│
└── server/                    # Node.js signaling server
    ├── src/
    │   ├── index.js           # Express + Socket.io server
    │   └── roomManager.js     # In-memory room state
    ├── package.json
    └── .env.example
```

---

## 🚀 Getting Started

### Prerequisites

- Node.js ≥ 18
- npm ≥ 9

### 1. Clone / Navigate

```bash
cd video-conference
```

### 2. Setup the Server

```bash
cd server
cp .env.example .env
npm install
npm run dev
```

Server runs on **http://localhost:5000**

### 3. Setup the Client

```bash
cd ../client
cp .env.example .env
npm install
npm run dev
```

Client runs on **http://localhost:5173**

---

## 🧪 Testing a Meeting

1. Open **http://localhost:5173** in Tab 1
2. Click **"Create Meeting"** → room created, you'll be on the waiting screen
3. Copy the Meeting ID
4. Open **http://localhost:5173** in Tab 2 (or incognito)
5. Click **"Join Meeting"** → paste the room ID → join
6. ✅ Both tabs should now have video/audio flowing

**To test room limit:** Try opening a 3rd tab and joining the same room → you'll see "Room is full."

---

## 🔌 Where Socket.io Is Used

Socket.io is the **signaling channel only** — it never carries video or audio.

| Event | Direction | Purpose |
|---|---|---|
| `create-room` | Client → Server | Register room as initiator |
| `join-room` | Client → Server | Join existing room |
| `room-created` | Server → Client | Confirm room creation |
| `user-joined` | Server → Initiator | Partner joined — start WebRTC |
| `ready` | Server → Receiver | Initiator info — prepare WebRTC |
| `signal` | Client → Server | Forward SDP/ICE to partner |
| `return-signal` | Server → Client | Deliver SDP/ICE from partner |
| `user-left` | Server → Client | Partner disconnected |
| `room-full` | Server → Client | Room has 2 participants already |
| `room-not-found` | Server → Client | Invalid room ID |

---

## 📡 Where Simple Peer Is Used

Simple Peer (`useWebRTC.js`) wraps the browser's native `RTCPeerConnection` API.

| Action | Simple Peer Role |
|---|---|
| Initiator creates offer | `SimplePeer({ initiator: true })` auto-generates SDP offer |
| Signal forwarding | `peer.on('signal', data => socket.emit('signal', data))` |
| Receiving signal | `peer.signal(incomingData)` processes SDP/ICE from partner |
| Remote stream | `peer.on('stream', stream => setRemoteStream(stream))` |
| Screen share | `peer.replaceTrack(old, new, stream)` swaps video track |

---

## 🔄 WebRTC Signaling Flow

```
Participant A (Initiator)          Socket.io Server          Participant B (Receiver)
        |                               |                           |
        |───create-room(roomId)────────>|                           |
        |<──room-created─────────────────|                           |
        |                               |<──join-room(roomId)───────|
        |<──user-joined(B's socketId)───|                           |
        |                               |───ready(A's socketId)────>|
        |                               |                           |
        | [A: SimplePeer initiator=true]                            |
        | [B: SimplePeer initiator=false]                           |
        |                               |                           |
        |───signal(SDP offer, to=B)────>|                           |
        |                               |───return-signal(offer)───>|
        |                               |                           |
        |                               |<──signal(SDP answer, to=A)|
        |<──return-signal(answer)────────|                           |
        |                               |                           |
        |    [ICE candidates trickled same way until connected]     |
        |                               |                           |
        |<═══════ Direct P2P Media Stream (Audio + Video) ═════════>|
        |     [via WebRTC SRTP — Socket.io no longer involved]      |
```

---

## 🎨 Design System

- **Theme**: Dark glassmorphism
- **Font**: Inter (Google Fonts)
- **Colors**: Violet/Purple primary, Cyan accent, Emerald/Red status
- **Glass**: `backdrop-filter: blur(16-24px)` with semi-transparent borders
- **Animations**: Tailwind custom keyframes (fadeIn, slideUp, participant join, toast slide)

---

## 🔐 Security Notes

- WebRTC DTLS-SRTP encrypts all media in transit
- No media data touches the signaling server
- Room IDs are randomly generated 12-char hex strings
- HTTPS required in production (browsers block `getUserMedia` on HTTP)

---

## 📦 Environment Variables

**Server** (`server/.env`):
```env
PORT=5000
CLIENT_URL=http://localhost:5173
```

**Client** (`client/.env`):
```env
VITE_SERVER_URL=http://localhost:5000
```

---

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, Tailwind CSS v3 |
| Routing | React Router v6 |
| WebRTC | Simple Peer (wraps RTCPeerConnection) |
| Signaling | Socket.io (client + server) |
| Backend | Node.js, Express |
| STUN | Google Public STUN servers |

---

## 📜 License

MIT
