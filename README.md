# 🚀 Qwen CLI OpenAI Worker

Transform Alibaba's Qwen models into OpenAI-compatible endpoints using Cloudflare Workers. Uses OAuth2 authentication from the official Qwen Code CLI — no API keys required.

## ✨ Key Features

- 🔐 **OAuth2 Auth** — uses your Alibaba account, no API keys needed
- 🎯 **OpenAI-Compatible** — drop-in replacement for `/v1/chat/completions`
- 🔀 **Multi-Account Rotation** — automatic failover across accounts on rate limits
- 🖼️ **Vision Support** — image input via standard OpenAI `image_url` format
- 🛠️ **Tool Calling** — native function/tool call passthrough
- ⚡ **Edge Deployed** — Cloudflare Workers with KV token caching

## 🤖 Supported Models

| Model ID | Description | Context | Max Output | Vision |
|---|---|---|---|---|
| `coder-model` | Qwen 3.5 Plus — highest-performance coding model (default) | **1M** | 64K | ✅ |

> **Note:** The Qwen OAuth tier exposes a single model alias `coder-model` which the Qwen servers resolve to the current best coding model (currently Qwen 3.5 Plus). The alias is future-proof — if Alibaba upgrades the underlying model, your worker automatically benefits.
> Source of truth: [`packages/core/src/models/constants.ts`](D:\laragon\www\qwen-code\packages\core\src\models\constants.ts) in the Qwen Code CLI repo.

---

## 🛠️ Setup

### Prerequisites

- **Alibaba Account** with access to Qwen Code
- **Cloudflare Account** with Workers enabled (free tier is sufficient)
- **Node.js** installed

---

### Step 1: Get OAuth2 Credentials

```bash
# Install Qwen Code CLI
npm install -g @qwen-code/qwen-code

# Authenticate (follow the browser flow)
qwen
```

Your credentials are automatically saved at:

- **Windows:** `C:\Users\USERNAME\.qwen\oauth_creds.json`
- **macOS/Linux:** `~/.qwen/oauth_creds.json`

The file looks like this (see `qwen_oauth_creds.example.json`):

```json
{
  "access_token": "tsnT2TEi_...",
  "token_type": "Bearer",
  "refresh_token": "mevR9caH_...",
  "resource_url": "portal.qwen.ai",
  "expiry_date": 1772230339552
}
```

> **Important:** The `resource_url` field is Qwen-specific (not present in Google/Gemini credentials). The worker uses this to construct the correct API endpoint: `https://{resource_url}/v1/chat/completions`.

---

### Step 2: Clone & Install

```bash
git clone https://github.com/kushaldotdev/gemini-cli-openai-compatable-api-multiaccount-supported .
npm install
```

---

### Step 3: Create a KV Namespace

```bash
npx wrangler kv namespace create "QWEN_CLI_KV"
```

Copy the returned `id` and paste it into `wrangler.toml`:

```toml
kv_namespaces = [
  { binding = "QWEN_CLI_KV", id = "YOUR_KV_ID_HERE" }
]
```

---

### Step 4: Configure Environment

Create a `.dev.vars` file in the project root (copy from `.dev.vars.example`).

> **Pro Tip:** You can also create a file named `qwen_oauth_creds.json` in the root directory and paste your JSON credentials there. The `configure-secrets.js` script will automatically pick it up.

#### Single Account Setup

```bash
# Paste the full contents of ~/.qwen/oauth_creds.json as a single JSON value
QWEN_SERVICE_ACCOUNT={"access_token":"tsnT2TEi_...","token_type":"Bearer","refresh_token":"mevR9caH_...","resource_url":"portal.qwen.ai","expiry_date":1772230339552}

# Optional: protect the endpoint with an API key
# OPENAI_API_KEY=sk-your-custom-key
```

#### Multi-Account Setup (for higher rate limits)

```bash
# Array of credentials — one JSON object per account
QWEN_SERVICE_ACCOUNT=[{"access_token":"...","refresh_token":"...","resource_url":"portal.qwen.ai","expiry_date":...},{"access_token":"...","refresh_token":"...","resource_url":"portal.qwen.ai","expiry_date":...}]

# Required to activate multi-account rotation
ENABLE_MULTI_ACCOUNT=true

# Optional: protect the endpoint with an API key
# OPENAI_API_KEY=sk-your-custom-key
```

---

### Step 5: Deploy

```bash
# Upload secrets to Cloudflare (reads from .dev.vars or qwen_oauth_creds.json)
node configure-secrets.js

# Deploy the worker
npm run deploy
```

---

## 🔑 Token Refresh

The worker **automatically refreshes** your OAuth tokens when they expire. No manual action is needed. Tokens are cached in Cloudflare KV to minimise refresh calls.

Token refresh uses Qwen's public OAuth endpoint:
- **URL:** `https://chat.qwen.ai/api/v1/oauth2/token`
- **Client ID:** `f0304373b74a44d2b584a3fb70ca9e56` (hardcoded in the Qwen Code CLI — public, safe to include)
- **No client secret required** — Qwen uses a public OAuth client flow.

---

## 🔄 Multi-Account Rotation

When `ENABLE_MULTI_ACCOUNT=true` and `QWEN_SERVICE_ACCOUNT` is an array:

- On each request the worker picks the next healthy account in round-robin order.
- If an account hits a `429` or `503`, it is marked as rate-limited for 60 seconds.
- The worker automatically retries with the next available account (up to 3 attempts).
- Account health state is stored in Cloudflare KV.

---

## 💻 Local Development

```bash
npm run dev
```

The worker runs at `http://localhost:8787`. Make sure your `.dev.vars` file exists.

---

## 🌐 Usage

Point any OpenAI-compatible client to your worker URL:

```
Base URL: https://your-worker.your-subdomain.workers.dev/v1
API Key:  (leave blank, or whatever you set in OPENAI_API_KEY)
```

### Example: cURL

```bash
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "coder-model",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": false
  }'
```

### Example: Streaming

```bash
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "coder-model",
    "messages": [{"role": "user", "content": "Write a haiku."}],
    "stream": true
  }'
```

### Example: List Models

```bash
curl https://your-worker.workers.dev/v1/models
```

---

## 🔧 Debug Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/v1/debug/cache` | `GET` | Show current token cache status and account info |
| `/v1/debug/cache/clear` | `POST` | Force-clear the KV token cache |

---

## 📁 Project Structure

```
src/
├── index.ts                  # App entry point, middleware, route registration
├── config.ts                 # Qwen OAuth constants (client ID, refresh URL, KV keys)
├── constants.ts              # Rate limit codes, multi-account config
├── types.ts                  # TypeScript interfaces (Env, QwenCredentials, etc.)
├── models.ts                 # Qwen model registry and helpers
├── auth.ts                   # OAuth2 token manager (refresh, KV cache, rotation)
├── middlewares/
│   ├── auth.ts               # OPENAI_API_KEY guard middleware
│   └── logging.ts            # Request/response logging middleware
└── routes/
    ├── openai.ts             # /v1/models and /v1/chat/completions passthrough proxy
    └── debug.ts              # /v1/debug/cache endpoints
```

---

## ⚙️ Environment Variables Reference

| Variable | Required | Description |
|---|---|---|
| `QWEN_SERVICE_ACCOUNT` | ✅ Yes | JSON from `~/.qwen/oauth_creds.json`. Single object or array for multi-account. |
| `QWEN_CLI_KV` | ✅ Yes | KV namespace binding (set in `wrangler.toml`) |
| `ENABLE_MULTI_ACCOUNT` | ❌ No | Set to `"true"` to enable round-robin account rotation |
| `OPENAI_API_KEY` | ❌ No | If set, clients must send `Authorization: Bearer <key>` |

---

## 🏗️ How it Works

```
Client (Qwen Code CLI / any OpenAI client)
  │
  ▼
Cloudflare Worker (this project)
  │  1. Validate request
  │  2. Load OAuth token (from KV cache or refresh via Qwen OAuth)
  │  3. Forward request with Bearer token + DashScope headers
  ▼
Qwen API (https://portal.qwen.ai/v1)
  │  Native OpenAI-compatible SSE response
  ▼
Client receives stream directly (no transformation needed)
```

No request/response translation is needed — Qwen's API is natively OpenAI-compatible.
