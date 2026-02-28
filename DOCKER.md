# Docker Development Guide

This document explains how to run the Qwen CLI OpenAI Worker locally using Docker.

## Prerequisites

- Docker and Docker Compose installed
- A `.dev.vars` file with your Qwen credentials (copy from `.dev.vars.example`)

## Quick Start

```bash
# 1. Copy and fill in environment variables
cp .dev.vars.example .dev.vars
# Edit .dev.vars — paste your QWEN_SERVICE_ACCOUNT credentials

# 2. Start the development environment
npm run docker:dev

# 3. Test the API
curl http://localhost:8787/
curl http://localhost:8787/v1/models
```

## Available Docker Commands

| Command | Description |
|---|---|
| `npm run docker:build` | Build the Docker image |
| `npm run docker:dev` | Build and start with live logs (recommended) |
| `npm run docker:start` | Start existing containers |
| `npm run docker:stop` | Stop running containers |
| `npm run docker:clean` | Stop and remove volumes (clears KV data) |
| `npm run docker:logs` | Stream container logs |
| `npm run docker:shell` | Open a shell inside the container |

## How It Works

- **Container**: Node.js 20 slim
- **Runtime**: Wrangler dev + Miniflare (simulates Cloudflare Workers locally)
- **Storage**: KV data persisted to `qwen_storage_data` Docker volume

### File Structure in Container

```
/app/
├── src/                  # TypeScript source
├── .dev.vars             # Credentials (loaded by wrangler)
├── wrangler.toml         # Worker configuration
├── package.json
└── .mf/                  # Persistent miniflare KV storage
```

### Supported Environment Variables (in `.dev.vars`)

| Variable | Required | Description |
|---|---|---|
| `QWEN_SERVICE_ACCOUNT` | ✅ | Qwen OAuth credentials JSON |
| `ENABLE_MULTI_ACCOUNT` | ❌ | `"true"` to enable round-robin rotation |
| `OPENAI_API_KEY` | ❌ | If set, clients must authenticate |

## Development Workflow

### Code Changes

Files in `src/` are mounted into the container. Wrangler hot-reloads on save — no restart needed.

### Adding Dependencies

```bash
npm run docker:stop
npm run docker:dev  # Rebuilds with new deps
```

### Debugging

```bash
# View logs
npm run docker:logs

# Shell into container
npm run docker:shell
# Inside: check env, test endpoints, inspect KV
ls -la .mf/kv/
```

### Test Endpoints

```bash
# Info
curl http://localhost:8787/

# List models
curl http://localhost:8787/v1/models

# Chat completion
curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"coder-model","messages":[{"role":"user","content":"Hello!"}]}'

# Debug — token cache
curl http://localhost:8787/v1/debug/cache

# Debug — clear token cache
curl -X POST http://localhost:8787/v1/debug/cache/clear
```

## KV Data

KV data is stored in the `qwen_storage_data` Docker volume. To clear all cached tokens:

```bash
npm run docker:clean
```

## Troubleshooting

| Issue | Fix |
|---|---|
| Container won't start | Check `docker-compose up --build` for errors |
| `QWEN_SERVICE_ACCOUNT` not found | Verify `.dev.vars` exists and has the correct key |
| Port 8787 in use | Change port in `docker-compose.yml` |
| KV data stale | Run `npm run docker:clean` |

## Production Deployment

Docker is for **local development only**. For production, deploy directly:

```bash
node configure-secrets.js  # Upload secrets to Cloudflare
npm run deploy             # Deploy to Cloudflare Workers
```

Production KV namespace setup:

```bash
npx wrangler kv namespace create "QWEN_CLI_KV"
# Paste returned ID into wrangler.toml
```

## Security Notes

- `.dev.vars` is in `.gitignore` — never commit it
- Docker volumes store KV data unencrypted at rest (dev only)
- Use HTTPS in production via Cloudflare's built-in SSL
