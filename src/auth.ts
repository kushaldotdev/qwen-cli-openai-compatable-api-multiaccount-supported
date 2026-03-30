import { Env, QwenCredentials } from "./types";
import {
	QWEN_OAUTH_CLIENT_ID,
	QWEN_OAUTH_REFRESH_URL,
	TOKEN_BUFFER_TIME,
	KV_REFRESH_TOKEN_TTL_SECONDS,
	KV_TOKEN_KEY,
	KV_ACCOUNT_ROTATION_KEY,
	KV_ACCOUNT_HEALTH_PREFIX
} from "./config";
import { MULTI_ACCOUNT_CONFIG } from "./constants";

// Auth-related interfaces
interface TokenRefreshResponse {
	access_token: string;
	expires_in: number;
	resource_url?: string;
	refresh_token?: string;
}

interface CachedTokenData {
	access_token: string;
	expiry_date: number;
	cached_at: number;
	account_index?: number;
	refresh_token?: string;
}

interface TokenCacheInfo {
	cached: boolean;
	cached_at?: string;
	expires_at?: string;
	time_until_expiry_seconds?: number;
	is_expired?: boolean;
	refresh_token_persisted?: boolean;
	message?: string;
	error?: string;
}

interface AccountRotationState {
	current_index: number;
	last_rotation: number;
	total_accounts: number;
}

interface AccountHealthStatus {
	is_rate_limited: boolean;
	rate_limited_at?: number;
	last_success?: number;
}

/**
 * Handles OAuth2 authentication and manages token caching/refresh for Qwen.
 * Supports multi-account rotation for rate limit avoidance.
 */
export class AuthManager {
	private env: Env;
	private accessToken: string | null = null;
	private accounts: QwenCredentials[] = [];
	private currentAccountIndex: number = 0;
	private isMultiAccountMode: boolean = false;
	private accountIds: string[] = []; // Stable IDs for each account based on hash

	constructor(env: Env) {
		this.env = env;
	}

	/**
	 * Generates a stable unique ID for an account based on its refresh token.
	 */
	private async getAccountId(account: QwenCredentials): Promise<string> {
		const msgUint8 = new TextEncoder().encode(account.refresh_token);
		const hashBuffer = await crypto.subtle.digest("SHA-256", msgUint8);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		return hashArray
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("")
			.substring(0, 16);
	}

	/**
	 * Checks if multi-account mode is enabled.
	 */
	private isMultiAccountEnabled(): boolean {
		return this.env.ENABLE_MULTI_ACCOUNT === "true";
	}

	/**
	 * Parses and loads accounts from environment variable.
	 */
	public async loadAccounts(): Promise<void> {
		if (!this.env.QWEN_SERVICE_ACCOUNT) {
			throw new Error("`QWEN_SERVICE_ACCOUNT` environment variable not set. Please provide OAuth2 credentials JSON.");
		}

		try {
			const parsed = JSON.parse(this.env.QWEN_SERVICE_ACCOUNT);
			let rawAccounts: QwenCredentials[] = [];

			if (Array.isArray(parsed)) {
				if (parsed.length === 0) {
					throw new Error("QWEN_SERVICE_ACCOUNT array is empty.");
				}
				rawAccounts = parsed as QwenCredentials[];
			} else {
				rawAccounts = [parsed as QwenCredentials];
			}

			// Validate and generate IDs
			this.accounts = [];
			this.accountIds = [];
			for (let i = 0; i < rawAccounts.length; i++) {
				const account = rawAccounts[i];
				if (!account.refresh_token || !account.access_token) {
					throw new Error(`Invalid credentials at index ${i}: missing required fields`);
				}
				this.accounts.push(account);
				this.accountIds.push(await this.getAccountId(account));
			}

			this.isMultiAccountMode = this.isMultiAccountEnabled() && this.accounts.length > 1;
			console.log(`Loaded ${this.accounts.length} accounts. Multi-account mode: ${this.isMultiAccountMode}`);
		} catch (e: unknown) {
			if (e instanceof SyntaxError) {
				throw new Error(`Failed to parse QWEN_SERVICE_ACCOUNT: Invalid JSON format. ${e.message}`);
			}
			throw e;
		}
	}

	/**
	 * Gets the current account rotation state from KV storage.
	 */
	private async getRotationState(): Promise<AccountRotationState> {
		try {
			const state = await this.env.QWEN_CLI_KV.get(KV_ACCOUNT_ROTATION_KEY, "json");
			if (state) {
				const parsedState = state as AccountRotationState;
				if (parsedState.current_index >= this.accounts.length) {
					parsedState.current_index = 0;
				}
				return parsedState;
			}
		} catch (error) {
			console.log("No rotation state found or error:", error);
		}

		return {
			current_index: 0,
			last_rotation: Date.now(),
			total_accounts: this.accounts.length
		};
	}

	/**
	 * Updates the account rotation state in KV storage.
	 */
	private async updateRotationState(state: AccountRotationState): Promise<void> {
		try {
			await this.env.QWEN_CLI_KV.put(KV_ACCOUNT_ROTATION_KEY, JSON.stringify(state));
		} catch (error) {
			console.error("Failed to update rotation state:", error);
		}
	}

	/**
	 * Gets the health status for a specific account.
	 */
	private async getAccountHealth(accountIndex: number): Promise<AccountHealthStatus> {
		try {
			const accountId = this.accountIds[accountIndex];
			const health = await this.env.QWEN_CLI_KV.get(`${KV_ACCOUNT_HEALTH_PREFIX}${accountId}`, "json");
			if (health) {
				return health as AccountHealthStatus;
			}
		} catch (error) {
			console.log(`No health data for account at index ${accountIndex}:`, error);
		}

		return {
			is_rate_limited: false
		};
	}

	/**
	 * Updates the health status for a specific account.
	 */
	private async updateAccountHealth(accountIndex: number, health: AccountHealthStatus): Promise<void> {
		try {
			const accountId = this.accountIds[accountIndex];
			await this.env.QWEN_CLI_KV.put(`${KV_ACCOUNT_HEALTH_PREFIX}${accountId}`, JSON.stringify(health), {
				expirationTtl: Math.floor(MULTI_ACCOUNT_CONFIG.RATE_LIMIT_COOLDOWN_MS / 1000) + 60
			});
		} catch (error) {
			console.error(`Failed to update health for account at index ${accountIndex}:`, error);
		}
	}

	/**
	 * Marks an account as rate-limited.
	 */
	public async markAccountRateLimited(accountIndex: number): Promise<void> {
		console.log(`Marking account ${accountIndex} as rate-limited`);
		await this.updateAccountHealth(accountIndex, {
			is_rate_limited: true,
			rate_limited_at: Date.now()
		});
	}

	/**
	 * Marks an account as healthy (successful request).
	 */
	public async markAccountHealthy(accountIndex?: number): Promise<void> {
		const idx = accountIndex !== undefined ? accountIndex : this.currentAccountIndex;
		await this.updateAccountHealth(idx, {
			is_rate_limited: false,
			last_success: Date.now()
		});
	}

	/**
	 * Checks if an account is currently rate-limited with cooldown period.
	 */
	private async isAccountRateLimited(accountIndex: number): Promise<boolean> {
		const health = await this.getAccountHealth(accountIndex);

		if (!health.is_rate_limited || !health.rate_limited_at) {
			return false;
		}

		const timeSinceRateLimit = Date.now() - health.rate_limited_at;
		if (timeSinceRateLimit > MULTI_ACCOUNT_CONFIG.RATE_LIMIT_COOLDOWN_MS) {
			await this.markAccountHealthy(accountIndex);
			return false;
		}

		return true;
	}

	/**
	 * Finds the next available (non-rate-limited) account to use.
	 */
	public async findAvailableAccount(): Promise<number | null> {
		if (!this.isMultiAccountMode) {
			return 0; // Single account mode
		}

		const state = await this.getRotationState();
		let attempts = 0;
		let currentIndex = state.current_index;

		while (attempts < this.accounts.length) {
			const isRateLimited = await this.isAccountRateLimited(currentIndex);

			if (!isRateLimited) {
				console.log(`Found available account at index ${currentIndex}`);
				return currentIndex;
			}

			console.log(`Account ${currentIndex} is rate-limited, trying next`);
			currentIndex = (currentIndex + 1) % this.accounts.length;
			attempts++;
		}

		console.warn("All accounts are rate-limited!");
		return null; // All accounts are rate-limited
	}

	/**
	 * Rotates to the next account in multi-account mode.
	 */
	public async rotateToNextAccount(): Promise<void> {
		if (!this.isMultiAccountMode) {
			return;
		}

		const nextIndex = await this.findAvailableAccount();

		if (nextIndex === null) {
			throw new Error("All accounts are rate-limited. Please try again later.");
		}

		this.currentAccountIndex = nextIndex;

		const state: AccountRotationState = {
			current_index: (nextIndex + 1) % this.accounts.length,
			last_rotation: Date.now(),
			total_accounts: this.accounts.length
		};
		await this.updateRotationState(state);

		console.log(`Rotated to account ${this.currentAccountIndex}`);
	}

	/**
	 * Initializes authentication using OAuth2 credentials with KV storage caching.
	 */
	public async initializeAuth(): Promise<void> {
		if (this.accounts.length === 0) {
			await this.loadAccounts();
		}

		if (this.isMultiAccountMode) {
			await this.rotateToNextAccount();
		}

		try {
			const accountId = this.accountIds[this.currentAccountIndex];
			const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;

			let cachedTokenData: CachedTokenData | null = null;
			try {
				const cachedToken = await this.env.QWEN_CLI_KV.get(cacheKey, "json");
				if (cachedToken) {
					cachedTokenData = cachedToken as CachedTokenData;
					console.log(`Found cached token for account ${this.currentAccountIndex} (${accountId})`);
					
					// IMPORTANT: Always restore the refresh token from KV if present, even if access token is expired,
					// because the KV refresh token is the most up-to-date one.
					if (cachedTokenData.refresh_token) {
						this.accounts[this.currentAccountIndex].refresh_token = cachedTokenData.refresh_token;
					}
				}
			} catch (kvError) {
				console.log("No cached token found in KV storage or KV error:", kvError);
			}

			if (cachedTokenData) {
				const timeUntilExpiry = cachedTokenData.expiry_date - Date.now();
				if (timeUntilExpiry > TOKEN_BUFFER_TIME) {
					this.accessToken = cachedTokenData.access_token;
					console.log(`Using cached token, valid for ${Math.floor(timeUntilExpiry / 1000)} more seconds`);
					return;
				}
				console.log("Cached token expired or expiring soon");
			}

			const oauth2Creds = this.accounts[this.currentAccountIndex];
			const timeUntilExpiry = oauth2Creds.expiry_date - Date.now();

			if (timeUntilExpiry > TOKEN_BUFFER_TIME) {
				this.accessToken = oauth2Creds.access_token;
				console.log(
					`Original token for account ${this.currentAccountIndex} is valid for ${Math.floor(timeUntilExpiry / 1000)} more seconds`
				);
				await this.cacheTokenInKV(
					oauth2Creds.access_token, 
					oauth2Creds.expiry_date, 
					this.currentAccountIndex, 
					oauth2Creds.refresh_token
				);
				return;
			}

			console.log(`Refreshing token for account ${this.currentAccountIndex}...`);
			await this.refreshAndCacheToken(oauth2Creds.refresh_token, this.currentAccountIndex);
		} catch (e: unknown) {
			const errorMessage = e instanceof Error ? e.message : String(e);
			console.error("Failed to initialize authentication:", e);

			if (this.isMultiAccountMode) {
				console.log("Marking current account as problematic and trying next account...");
				await this.markAccountRateLimited(this.currentAccountIndex);

				const nextAccount = await this.findAvailableAccount();
				if (nextAccount !== null && nextAccount !== this.currentAccountIndex) {
					this.currentAccountIndex = nextAccount;
					return this.initializeAuth();
				}
			}

			throw new Error("Authentication failed: " + errorMessage);
		}
	}

	/**
	 * Refresh the OAuth token directly from Qwen and cache it in KV storage.
	 */
	public async refreshAndCacheToken(refreshToken: string, accountIndex: number): Promise<void> {
		console.log(`Refreshing OAuth token for account ${accountIndex}...`);

		// Qwen OAuth is a public client Flow, secret is not required.
		const refreshResponse = await fetch(QWEN_OAUTH_REFRESH_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json"
			},
			body: new URLSearchParams({
				client_id: QWEN_OAUTH_CLIENT_ID,
				refresh_token: refreshToken,
				grant_type: "refresh_token"
			})
		});

		if (!refreshResponse.ok) {
			const errorText = await refreshResponse.text();
			console.error("Token refresh failed:", errorText);
			throw new Error(`Token refresh failed: ${errorText}`);
		}

		const refreshData = (await refreshResponse.json()) as TokenRefreshResponse;
		this.accessToken = refreshData.access_token;

		// Qwen might return a refreshed resource URL or new refresh token. Update in memory.
		if (refreshData.resource_url) {
			this.accounts[accountIndex].resource_url = refreshData.resource_url;
		}
		if (refreshData.refresh_token) {
			this.accounts[accountIndex].refresh_token = refreshData.refresh_token;
		}

		const expiryTime = Date.now() + refreshData.expires_in * 1000;

		console.log(`Token refreshed successfully for account ${accountIndex}`);
		console.log(`New token expires in ${refreshData.expires_in} seconds`);

		await this.cacheTokenInKV(refreshData.access_token, expiryTime, accountIndex, refreshData.refresh_token);
	}

	/**
	 * Cache the access token and refresh token in KV storage.
	 */
	private async cacheTokenInKV(
		accessToken: string,
		expiryDate: number,
		accountIndex: number,
		refreshToken?: string
	): Promise<void> {
		try {
			const accountId = this.accountIds[accountIndex];
			const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;

			const tokenData: CachedTokenData = {
				access_token: accessToken,
				expiry_date: expiryDate,
				cached_at: Date.now(),
				account_index: accountIndex
			};

			if (refreshToken) {
				tokenData.refresh_token = refreshToken;
			}

			// If we have a refresh token, we want the KV entry to live for 30 days
			// so the refresh token isn't lost during idle periods. 
			// Otherwise use the access token expiry.
			const accessTokenTtl = Math.floor((expiryDate - Date.now()) / 1000) - 300; // 5 minutes buffer
			const ttlSeconds = refreshToken ? KV_REFRESH_TOKEN_TTL_SECONDS : accessTokenTtl;

			if (ttlSeconds > 0) {
				await this.env.QWEN_CLI_KV.put(cacheKey, JSON.stringify(tokenData), {
					expirationTtl: ttlSeconds
				});
				console.log(
					`Token cached in KV storage for account ${accountIndex} (${accountId}) with TTL of ${ttlSeconds} seconds`
				);
			} else {
				console.log("Token expires too soon and no refresh token provided, not caching in KV");
			}
		} catch (kvError) {
			console.error("Failed to cache token in KV storage:", kvError);
		}
	}

	/**
	 * Clear cached token from KV storage.
	 */
	public async clearTokenCache(): Promise<void> {
		try {
			for (const accountId of this.accountIds) {
				const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;
				await this.env.QWEN_CLI_KV.delete(cacheKey);
			}
			console.log(`Cleared cached tokens for all ${this.accountIds.length} accounts from KV storage`);
		} catch (kvError) {
			console.log("Error clearing KV cache:", kvError);
		}
	}

	/**
	 * Get cached token info from KV storage.
	 */
	public async getCachedTokenInfo(): Promise<TokenCacheInfo> {
		try {
			const accountId = this.accountIds[this.currentAccountIndex];
			const cacheKey = accountId ? `${KV_TOKEN_KEY}_${accountId}` : KV_TOKEN_KEY;

			const cachedToken = await this.env.QWEN_CLI_KV.get(cacheKey, "json");
			if (cachedToken) {
				const tokenData = cachedToken as CachedTokenData;
				const timeUntilExpiry = tokenData.expiry_date - Date.now();

				return {
					cached: true,
					cached_at: new Date(tokenData.cached_at).toISOString(),
					expires_at: new Date(tokenData.expiry_date).toISOString(),
					time_until_expiry_seconds: Math.floor(timeUntilExpiry / 1000),
					is_expired: timeUntilExpiry < 0,
					refresh_token_persisted: !!tokenData.refresh_token
				};
			}
			return { cached: false, message: "No token found in cache" };
		} catch (e: unknown) {
			const errorMessage = e instanceof Error ? e.message : String(e);
			return { cached: false, error: errorMessage };
		}
	}

	/**
	 * Get the current access token.
	 */
	public getAccessToken(): string | null {
		return this.accessToken;
	}

	/**
	 * Get the resource URL of the currently active account.
	 */
	public getCurrentResourceUrl(): string {
		return this.accounts[this.currentAccountIndex]?.resource_url || "portal.qwen.ai";
	}

	/**
	 * Get the current account index (useful for debugging).
	 */
	public getCurrentAccountIndex(): number {
		return this.currentAccountIndex;
	}

	/**
	 * Get the unique ID for the current account.
	 */
	public getCurrentAccountId(): string {
		return this.accountIds[this.currentAccountIndex] || "unknown-account";
	}

	/**
	 * Get total number of accounts configured.
	 */
	public getTotalAccounts(): number {
		return this.accounts.length;
	}

	/**
	 * Check if multi-account mode is active.
	 */
	public isMultiAccount(): boolean {
		return this.isMultiAccountMode;
	}

	/**
	 * Forced loop to refresh and cache tokens for all accounts.
	 * Used by cron triggers to keep refresh tokens alive.
	 */
	public async keepAliveAllAccounts(): Promise<void> {
		if (this.accounts.length === 0) {
			await this.loadAccounts();
		}

		console.log(`Running keep-alive for ${this.accounts.length} accounts...`);
		
		for (let i = 0; i < this.accounts.length; i++) {
			try {
				// Restore refresh token from KV if available, since env var might be stale
				const accountId = this.accountIds[i];
				const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;
				try {
					const cachedToken = await this.env.QWEN_CLI_KV.get(cacheKey, "json");
					if (cachedToken && (cachedToken as CachedTokenData).refresh_token) {
						this.accounts[i].refresh_token = (cachedToken as CachedTokenData).refresh_token as string;
					}
				} catch (e) {
					// Ignore KV errors here
				}

				const currentRefreshToken = this.accounts[i].refresh_token;
				await this.refreshAndCacheToken(currentRefreshToken, i);
			} catch (error) {
				console.error(`Failed to keep-alive account ${i}:`, error);
			}
		}
	}
}
