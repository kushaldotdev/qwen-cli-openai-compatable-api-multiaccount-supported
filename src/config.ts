// --- Qwen OAuth Constants ---
export const QWEN_OAUTH_CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56"; // Public client, safe to hardcode
export const QWEN_OAUTH_REFRESH_URL = "https://chat.qwen.ai/api/v1/oauth2/token";

// --- Token Management ---
export const TOKEN_BUFFER_TIME = 5 * 60 * 1000; // 5 minutes in milliseconds
export const KV_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days in seconds
export const KV_TOKEN_KEY = "qwen_oauth_token_cache";
export const KV_ACCOUNT_ROTATION_KEY = "account_rotation_state";
export const KV_ACCOUNT_HEALTH_PREFIX = "account_health_";

// --- OpenAI API Constants ---
export const OPENAI_CHAT_COMPLETION_OBJECT = "chat.completion.chunk";
export const OPENAI_MODEL_OWNER = "qwen-code-cli";
