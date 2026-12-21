---
title: Web Voice Agent
seo_title: "Web Voice Assistant: Browser Voice Agent with the Grok API"
description: A React client with swappable Python and Node.js backends that mint ephemeral tokens for the Voice Agent API.
type: app
level: intermediate
languages: [typescript, python]
code:
  typescript: .
  python: xai/backend-python
capabilities: [voice]
env: [XAI_API_KEY]
icon: browser
authors: [Damien Murphy]
date: 2025-12-15
---

# Web Voice Agent

This example builds a voice agent that runs in the browser, with a React client and swappable Python and Node.js backends that mint ephemeral tokens. The browser then connects directly to the Grok realtime voice API. The frontend stays the same when you change the server behind it.

> **Note:** These are example implementations for learning and development, and they aren't production-ready without additional hardening.

## Architecture

All examples follow this architecture:
```
Browser (Web Client)
    ↓ POST /session
Backend (Python or Node.js)
    ↓ client secret
Browser (Web Client)
    ↓ WebSocket
XAI Realtime Voice API
```

## Components

### Frontend
**Location**: `client/`

- Single React + TypeScript web application
- Works with both Python and Node.js backends
- Features:
  - Real-time audio streaming
  - Debug console (shows all non-audio WebSocket messages)
  - Live conversation transcript
  - Microphone level indicator

### Backends

All backends expose the **same REST and WebSocket API**, making them interchangeable from the frontend's perspective. All run on port 8000 by default.

#### XAI backends
**Location**: `xai/`

- **Python**: `xai/backend-python/` - FastAPI
- **Node.js**: `xai/backend-nodejs/` - Express

## Quick start

### 1. Choose and start a backend

All backends use port 8000, so you can only run one at a time.

**XAI Python Backend:**
```bash
cd xai/backend-python
./start.sh
```

**XAI Node.js Backend:**
```bash
cd xai/backend-nodejs
./start.sh
```

### 2. Start the frontend

```bash
cd client
./start.sh
```

### 3. Open the browser

Navigate to `http://localhost:5173`

## Features

### Common to all backends
- `POST /session` to mint an ephemeral client secret
- Health check endpoint
- Voice and instruction defaults returned with the token

### Frontend features
- Web Audio API for microphone and speaker
- Real-time audio visualization
- Debug console (excludes audio messages)
- Live conversation transcript
- Clean black/white UI
- TypeScript support

## Shared API contract

All backends implement the same API:

### REST endpoints
```
GET  /                      - Service info
GET  /health                - Health check
POST /session               - Mint an ephemeral client secret
```

`POST /session` returns `client_secret.value`, `client_secret.expires_at`, `voice`, and `instructions`. The browser then opens the realtime WebSocket with that token.

## Configuration

### Backend environment variables
```bash
# API key
XAI_API_KEY=your_key

# Server configuration (same for all)
PORT=8000
VOICE=ara
INSTRUCTIONS="You are a helpful voice assistant. You are speaking to a user in real-time over audio. Keep your responses conversational and concise since they will be spoken aloud."
```

### Frontend environment variables
```bash
# Backend URL (same for all backends)
VITE_API_BASE_URL=http://localhost:8000
```

## Testing different backends

Since the frontend is backend-agnostic, you can test different backends easily:

1. Stop current backend (Ctrl+C)
2. Start a different backend
3. Refresh the browser (frontend doesn't need restart)
4. Click START to connect to the new backend

## Audio format

All examples use:
- **Sample Rate**: Native browser sample rate (typically 48kHz, 44.1kHz, or 24kHz) - auto-detected
- **Format**: PCM16 (16-bit signed integer)
- **Channels**: Mono
- **Transport**: Base64 encoded in JSON WebSocket messages to the realtime API
- **Chunk Duration**: ~100ms

**Note**: The frontend automatically detects the browser's native audio sample rate and configures the session accordingly, eliminating resampling overhead and improving audio quality.

## Prerequisites

### All examples
- XAI API key
- Modern web browser with Web Audio API support

### Python backends
- Python 3.8+
- pip and venv

### Node.js backends
- Node.js 18+
- npm

### Frontend
- Node.js 18+
- npm

**Note**: Mobile browsers not officially supported.

