import { Hono } from "hono";
import { Env } from "../types";
import { AuthManager } from "../auth";
import { KV_ACCOUNT_ROTATION_KEY } from "../config";

export const DebugRoute = new Hono<{ Bindings: Env }>();

/**
 * Check token cache status for the current active account
 */
DebugRoute.get("/cache", async (c) => {
	try {
		const authManager = new AuthManager(c.env);
		await authManager.initializeAuth();

		const currentId = authManager.getCurrentAccountId();
		const currentInfo = await authManager.getCachedTokenInfo();

		let rotationState = null;
		try {
			rotationState = await c.env.QWEN_CLI_KV.get(KV_ACCOUNT_ROTATION_KEY, "json");
		} catch {}

		return c.json({
			status: "success",
			multi_account_mode: authManager.isMultiAccount(),
			total_accounts: authManager.getTotalAccounts(),
			current_account: {
				id: currentId,
				index: authManager.getCurrentAccountIndex()
			},
			rotation_state: rotationState,
			token_cache: currentInfo
		});
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return c.json(
			{
				status: "error",
				message: `Failed to check cache: ${errorMessage}`
			},
			500
		);
	}
});

/**
 * Clear the token cache for all configured accounts
 */
DebugRoute.post("/cache/clear", async (c) => {
	try {
		const authManager = new AuthManager(c.env);
		// Force initialization to load accounts
		try {
			await authManager.loadAccounts();
		} catch {}

		await authManager.clearTokenCache();

		return c.json({
			status: "success",
			message: "Token cache has been cleared for all accounts"
		});
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return c.json(
			{
				status: "error",
				message: `Failed to clear cache: ${errorMessage}`
			},
			500
		);
	}
});
