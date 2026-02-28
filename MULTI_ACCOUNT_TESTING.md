# Multi-Account Support — Setup & Testing Guide

This guide explains how to configure and test multi-account rotation for higher Qwen API rate limits.

## How It Works

When `ENABLE_MULTI_ACCOUNT=true` and `QWEN_SERVICE_ACCOUNT` contains a JSON array of credentials:

- Requests cycle across accounts in round-robin
- A `429` or `503` response marks the current account as rate-limited for 60 seconds
- The worker automatically retries with the next available account (up to 3 attempts)
- Account health and rotation state are stored in Cloudflare KV

---

## Setup

### Step 1: Authenticate Multiple Qwen Accounts

```bash
# Account 1 — authenticate and copy credentials
qwen
cp ~/.qwen/oauth_creds.json account1.json

# Account 2 — delete existing creds, then authenticate again with a different Alibaba account
rm ~/.qwen/oauth_creds.json
qwen
cp ~/.qwen/oauth_creds.json account2.json
```

### Step 2: Create a Multi-Account Credentials File

Create `qwen_oauth_creds.json` in the project root as a JSON array:

```json
[
  {
    "access_token": "...",
    "token_type": "Bearer",
    "refresh_token": "...",
    "resource_url": "portal.qwen.ai",
    "expiry_date": 1772230339552
  },
  {
    "access_token": "...",
    "token_type": "Bearer",
    "refresh_token": "...",
    "resource_url": "portal.qwen.ai",
    "expiry_date": 1772230339552
  }
]
```

### Step 3: Configure `.dev.vars`

```bash
ENABLE_MULTI_ACCOUNT=true
# OPENAI_API_KEY=sk-your-test-key  (optional)
```

Then upload secrets:

```bash
node configure-secrets.js
```

---

## Testing

### Test 1: Basic Account Rotation

```bash
npm run dev

curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"coder-model","messages":[{"role":"user","content":"Hello"}]}'
```

Expected console output:
```
Loaded 2 accounts. Multi-account mode: true
Found available account at index 0
```

### Test 2: Rate Limit Fallback

Generate enough requests on account 0 to trigger a `429`. Expected logs:
```
Rate limit hit on account 0. Rotating...
Successfully rotated. Retrying request...
```

### Test 3: KV Health State

```bash
wrangler kv:key list --binding=QWEN_CLI_KV
```

Expected keys:
- `qwen_oauth_token_cache_<account_hash>` — per-account token cache
- `account_rotation_state` — current round-robin pointer
- `account_health_<account_hash>` — rate-limit cooldown state (if applicable)

### Test 4: Check Status via Debug Endpoint

```bash
curl http://localhost:8787/v1/debug/cache
```

Returns:
```json
{
  "status": "success",
  "multi_account_mode": true,
  "total_accounts": 2,
  "current_account": { "id": "abc123...", "index": 0 },
  "rotation_state": { "current_index": 1, "last_rotation": 1234567890 },
  "token_cache": { "cached": true, "expires_at": "2026-05-01T12:00:00.000Z" }
}
```

### Test 5: Clear Token Cache

```bash
curl -X POST http://localhost:8787/v1/debug/cache/clear
```

---

## Expected Behaviour

| Scenario | Behaviour |
|---|---|
| Normal operation | Requests rotate across accounts in round-robin |
| 429 / 503 on account N | Marks N as rate-limited, retries on next account |
| All accounts rate-limited | Returns last 429 to client after exhausting retries |
| Rate-limit cooldown expires | Account automatically recovers after 60 seconds |
| 401 mid-flight | Clears token cache and retries once |

---

## Troubleshooting

| Issue | Solution |
|---|---|
| "Authentication failed" | Check all accounts have valid `refresh_token` fields |
| Not rotating on rate limit | Verify `ENABLE_MULTI_ACCOUNT=true` and credentials are an array |
| Accounts not recovering | KV TTL may lag; force-clear with `/v1/debug/cache/clear` |
