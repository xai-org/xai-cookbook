# XAI Voice Web Backend - Python

> **IMPORTANT DISCLAIMER**
> **These are example implementations for learning and development purposes only.**
> **NOT PRODUCTION-READY WITHOUT ADDITIONAL HARDENING.**

FastAPI server that mints ephemeral tokens for direct browser connections to XAI's realtime voice API.

## Features

- `POST /session` to mint an ephemeral client secret
- Health check endpoint
- Voice and instruction defaults returned with the token
- Real-time message logging

## Prerequisites

- Python 3.8 or higher
- XAI API key
- Virtual environment (created automatically by start script)

## Quick Start

1. **Configure Environment**
   ```bash
   cp .env.example .env
   # Edit .env and add your XAI_API_KEY
   ```

2. **Start the Server**
   ```bash
   ./start.sh
   ```

   The server will:
   - Create a virtual environment (if needed)
   - Install dependencies
   - Start on `http://localhost:8000`

## Manual Setup

If you prefer manual setup:

```bash
# Create virtual environment
python3 -m venv venv
source venv/bin/activate

# Install dependencies
pip install -r requirements.txt

# Start server
python main.py
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `XAI_API_KEY` | Your XAI API key (required) | - |
| `PORT` | Server port | `8000` |
| `INSTRUCTIONS` | Bot system instructions | "You are a helpful voice assistant..." |
| `VOICE` | Voice model to use | `ara` |
| `ALLOWED_ORIGINS` | CORS allowed origins (comma-separated) | `http://localhost:3000,http://localhost:5173,http://localhost:8080` |

## API Endpoints

### REST Endpoints

#### `GET /`
Root endpoint with service information.

#### `GET /health`
Health check endpoint.
```json
{
  "status": "healthy",
  "provider": "XAI",
  "timestamp": "2025-12-03T..."
}
```

#### `POST /session`
Mint an ephemeral client secret for a direct browser connection to the realtime API.
```json
{
  "client_secret": {
    "value": "...",
    "expires_at": 1730000000
  },
  "voice": "ara",
  "instructions": "You are a helpful voice assistant..."
}
```

## Audio Format

- **Format**: PCM16
- **Sample Rate**: Native browser sample rate (auto-detected, typically 48kHz, 44.1kHz, or 24kHz)
- **Channels**: Mono
- **Encoding**: Base64 in WebSocket messages
- **Chunk Size**: ~100ms recommended

## Testing

Test the server with curl:

```bash
# Health check
curl http://localhost:8000/health

# Create session
curl -X POST http://localhost:8000/session
```

## Development

To enable auto-reload during development, edit `main.py`:

```python
uvicorn.run(
    "main:app",
    host="0.0.0.0",
    port=PORT,
    log_level="info",
    reload=True,  # Enable auto-reload
)
```

## Architecture

```
Web Client (Browser)
    ↓ POST /session
FastAPI Server (this)
    ↓ client secret
Web Client (Browser)
    ↓ WebSocket
XAI Realtime Voice API
```

## Dependencies

- `fastapi` - Web framework
- `uvicorn` - ASGI server
- `httpx` - HTTP client for ephemeral tokens
- `python-dotenv` - Environment variable management
- `slowapi` - Rate limiting

