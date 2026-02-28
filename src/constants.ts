/**
 * Constants for the Qwen CLI OpenAI Worker
 */

// HTTP status codes for rate limiting
export const RATE_LIMIT_STATUS_CODES = [429, 503] as const;

// Auto connection settings
export const DEFAULT_TEMPERATURE = 0.7;

// Multi-account configuration
export const MULTI_ACCOUNT_CONFIG = {
	RATE_LIMIT_COOLDOWN_MS: 60000, // 1 minute cooldown for rate-limited accounts
	MAX_ACCOUNT_RETRY_ATTEMPTS: 3 // Maximum number of accounts to try before giving up
} as const;
