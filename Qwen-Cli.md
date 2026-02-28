# Qwen CLI Reverse-Engineering Reference

This document serves as a permanent reference for the internal workings of the `@qwen-code/qwen-code` npm package. It contains the exact endpoints, tokens, and payloads required to build a compatible API proxy.

## 1. Authentication & Token Management

The Qwen CLI secures its free-tier API access using an OAuth2 Device Authorization flow with PKCE.

### Core OAuth Parameters

These are hardcoded into the Qwen CLI and are safe to use for our proxy:

- **Client ID**: `f0304373b74a44d2b584a3fb70ca9e56`
- **Scopes**: `openid profile email model.completion`
- **Device Code Endpoint**: `https://chat.qwen.ai/api/v1/oauth2/device/code`
- **Token Endpoint**: `https://chat.qwen.ai/api/v1/oauth2/token`
- **Grant Type (Refresh)**: `refresh_token`
- **Grant Type (Initial)**: `urn:ietf:params:oauth:grant-type:device_code`

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\qwen\qwenOAuth2.ts` (Lines 27-36)

### Token Refresh Logic

When an `access_token` expires (usually throwing a 401 or 403), the client must trade the `refresh_token` for a new pair.

- **Request Method**: `POST`
- **Target**: `https://chat.qwen.ai/api/v1/oauth2/token`
- **Headers**:
  - `Content-Type: application/x-www-form-urlencoded`
  - `Accept: application/json`
- **Body Data**:
  - `grant_type=refresh_token`
  - `refresh_token=<YOUR_REFRESH_TOKEN>`
  - `client_id=f0304373b74a44d2b584a3fb70ca9e56`
- **Success Response**: Returns a JSON object containing `access_token`, `token_type`, `expires_in`, and potentially a new `refresh_token` and `resource_url`.

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\qwen\qwenOAuth2.ts` (Lines 401-440)

## 2. API Endpoints

The AI model completion requests do **not** go to `chat.qwen.ai`. Instead, they go to the specific resource URL assigned during OAuth.

- **Storage Format**: The CLI stores a `resource_url` field in `~/.qwen/oauth_creds.json` (e.g., `"resource_url": "portal.qwen.ai"`).
- **Endpoint Construction**: The base URL must be prefixed with `https://` and suffixed with `/v1`.
- **Target Chat Endpoint**: `https://portal.qwen.ai/v1/chat/completions`

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\qwen\qwenContentGenerator.ts` (Lines 59-71)

## 3. Payload and Streaming Formats

The most significant architectural finding is that **the Qwen free-tier backend is fully OpenAI-compatible**.

Alibaba exposes a "Compatible Mode" API, and the Qwen CLI simply uses the official Node.js `openai` SDK mapped to that custom Base URL.

### Request Payload

You do **not** need to translate incoming standard openAI formats.

- Supports standard `messages` arrays (`role: "system" | "user" | "assistant"`).
- Supports standard `tools` arrays.
- Supports standard parameters like `max_tokens`, `temperature`, `stream`.

### Streaming Format

Because the backend is OpenAI compatible, if `stream: true` is passed, the Qwen server natively responds with the standard OpenAI Server-Sent Events (SSE) format:

```text
data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":1700000000,"model":"qwen-max","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}
```

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\core\openaiContentGenerator\provider\dashscope.ts` (Lines 64-86 & 102-145)

## 4. Special Headers

When making requests to the Qwen API (`portal.qwen.ai`), the Qwen CLI injects several specific DashScope headers. While the basic `Authorization: Bearer <access_token>` might work, it is highly recommended to include these to avoid blocks or formatting issues:

- `User-Agent`: `QwenCode/<version> (<platform>; <arch>)`
- `X-DashScope-CacheControl`: `enable`
- `X-DashScope-UserAgent`: `QwenCode/<version> (<platform>; <arch>)`
- `X-DashScope-AuthType`: `qwen-oauth`

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\core\openaiContentGenerator\provider\dashscope.ts` (Lines 48-62)

## 5. Caching and Optimization (Context Caching)

If caching is enabled, Qwen supports DashScope context caching. The CLI accomplishes this by mutating the payload slightly before sending it:

- It finds the last message in the `messages` array (or the `system` message if not streaming).
- It injects a custom `cache_control` property onto the content parts: `cache_control: { type: 'ephemeral' }`.
- _Note: For a simple proxy worker, it is easiest to ignore this and just pass the user's raw OpenAI payload straight to the Qwen backend._

**Source File**: `D:\laragon\www\qwen-code\packages\core\src\core\openaiContentGenerator\provider\dashscope.ts` (Lines 168-230)
