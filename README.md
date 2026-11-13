# ⚡ PeerDrop

> **Seamless, blazing-fast, peer-to-peer file sharing directly between devices in your browser.**  
> No file size limits. No intermediate servers. No cloud storage.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-peerdrop--5ra9.onrender.com-0071e3?style=for-the-badge&logo=render&logoColor=white)](https://peerdrop-5ra9.onrender.com/)
[![WebRTC](https://img.shields.io/badge/WebRTC-P2P%20DataChannel-34c759?style=for-the-badge)](https://webrtc.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

🔗 **Live App**: [https://peerdrop-5ra9.onrender.com/](https://peerdrop-5ra9.onrender.com/)

---

## ✨ Features

- **🚀 Multi-DataChannel Striping (4x Channels)**: Files are striped and transferred concurrently across up to 4 parallel WebRTC DataChannels with 16-byte `PDCK` binary framing, eliminating SCTP head-of-line blocking and saturating local bandwidth.
- **🧠 Server-Driven Adaptive Policy Engine**: Automatically evaluates peer device telemetry (CPU cores, RAM, battery, network link) on the server to dynamically dispatch tailored transfer recipes (`GIGABIT_LAN_BEAST`, `WIFI_LOCAL_TURBO`, `CELLULAR_5G_BURST`, `CELLULAR_LTE_PACED`) and specialized modular engines (`engine-desktop-turbo.js` vs. `engine-mobile-lite.js`).
- **⚡ Direct-to-Disk Streaming (Zero-RAM Overhead)**: Native Chromium File System Access API integration (`showSaveFilePicker`) writes incoming chunks directly to disk at their exact byte offsets, enabling 5GB–10GB+ file transfers with a constant ~30 MB RAM footprint.
- **🛡️ Cryptographic Bit-for-Bit Integrity**: Computes streaming CRC-32 (pre-computed 256-entry table) and SHA-256 in real time without memory copies, awarding a verified green shield badge upon mathematical equality.
- **💬 Encrypted P2P Secret Chat**: Direct peer-to-peer messaging channel with live typing indicators, delivery receipts, unread message badges, and instant history clearing.
- **🍏 Apple Liquid Glass UI & Interactive Starfield**: Frosted glassmorphism (`backdrop-filter: blur(30px)`), smooth card height transitions, and an interactive 2D Canvas celestial starfield that dynamically illuminates and weaves micro-constellations on mouse hover.
- **📱 Instant Pairing & Deep Linking**: Connect devices effortlessly using a **6-character room code** (`X7K9-P2`), one-tap **deep link**, or by scanning a vector SVG **QR Code** with a phone camera.
- **🔄 Session Resilience**: Connections survive unexpected page reloads and network blips through a 15-second grace period and auto-reconnect handshake with byte-offset seek resume.
- **🔒 Privacy First**: Your files never touch a server or cloud storage—transfers happen entirely device-to-device across encrypted peer tunnels.

> 📖 **Deep Technical Details**: For complete architectural diagrams, protocol specs, and algorithmic workflows, see [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md).

---

## 🛠️ Tech Stack

- **Frontend**: Vanilla JavaScript (ES Modules), Custom Liquid Glass CSS, SVG Icons, HTML5 File & Drag/Drop APIs.
- **Backend**: Node.js, Express (static asset delivery, QR generation, health monitoring).
- **Signaling**: Native WebSockets (`ws`) for lightweight peer discovery and session negotiation.
- **Network / NAT Traversal**: WebRTC (`RTCPeerConnection`, `RTCDataChannel`) with multi-STUN fallback support.

---

## 🚀 Quick Start (Local Setup)

### Prerequisites
- [Node.js](https://nodejs.org/) (v18 or higher recommended)
- Modern web browser (Chrome, Safari, Firefox, Edge)

### 1. Clone the repository
```bash
git clone https://github.com/Monukushwaha9026/PeerDrop.git
cd PeerDrop
```

### 2. Install dependencies
```bash
npm install
```

### 3. Start the server
```bash
npm start
```

Open [http://localhost:3000](http://localhost:3000) in two different browser tabs (or across two devices on the same local network) and start sharing!

---

## 🌐 Deploy to Render.com (Free)

Deploying PeerDrop live takes less than 2 minutes:

1. Fork or push this repository to your GitHub account.
2. Sign in to [Render.com](https://render.com).
3. Click **New +** ➔ **Web Service** and connect your `PeerDrop` repository.
4. Set the following options:
   - **Environment**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Plan**: `Free`
   - **Health Check Path** (under *Advanced*): `/health`
5. Click **Create Web Service**.

> Render automatically provisions free SSL (`https://` and `wss://`), which is required for camera QR scanning and WebRTC in production!

---

## 📂 Project Structure

```text
peerdrop/
├── public/               # Frontend Client
│   ├── assets/           # Logos, icons, and graphic assets
│   ├── css/              # Apple-inspired Liquid Glass motion styles
│   ├── js/
│   │   ├── app.js        # UI coordinator & lifecycle orchestrator
│   │   ├── fileSender.js # Chunking & backpressure stream sender
│   │   ├── fileReceiver.js# Blob buffer assembler & auto-downloader
│   │   ├── signaling.js  # WebSocket reconnection & message client
│   │   ├── ui.js         # DOM updates & animation drivers
│   │   └── webrtc.js     # RTCPeerConnection & DataChannel wrapper
│   └── index.html        # Main app entrypoint
├── server/               # Node.js Signaling & Web Server
│   ├── rooms.js          # Room state manager with reload grace period
│   ├── server.js         # Express app, QR route & health checks
│   └── signaling.js      # WebSocket signaling dispatcher
├── render.yaml           # One-click Render deployment blueprint
└── package.json          # Dependencies and scripts
```

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
