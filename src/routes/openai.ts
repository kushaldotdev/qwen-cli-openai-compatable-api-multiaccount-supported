import { Hono } from "hono";
import { Env, ChatCompletionRequest } from "../types";
import { AuthManager } from "../auth";
import { getAllModelIds, DEFAULT_MODEL, isValidModel } from "../models";
import { MULTI_ACCOUNT_CONFIG } from "../constants";
import { OPENAI_MODEL_OWNER } from "../config";
import { generateConversationId } from "../utils/conversation";

export const OpenAIRoute = new Hono<{ Bindings: Env }>();

/**
 * Handle model listing
 */
OpenAIRoute.get("/models", async (c) => {
	const modelIds = getAllModelIds();

	const response = {
		object: "list",
		data: modelIds.map((id) => ({
			id: id,
			object: "model",
			created: Math.floor(Date.now() / 1000),
			owned_by: OPENAI_MODEL_OWNER,
			permission: [],
			root: id,
			parent: null
		}))
	};

	return c.json(response);
});

/**
 * Handle individual model details
 */
OpenAIRoute.get("/models/:modelId", async (c) => {
	const modelId = c.req.param("modelId");

	if (!isValidModel(modelId)) {
		return c.json(
			{
				error: {
					message: `The model '${modelId}' does not exist or you do not have access to it.`,
					type: "invalid_request_error",
					param: "model",
					code: "model_not_found"
				}
			},
			404
		);
	}

	return c.json({
		id: modelId,
		object: "model",
		created: Math.floor(Date.now() / 1000),
		owned_by: OPENAI_MODEL_OWNER,
		permission: [],
		root: modelId,
		parent: null
	});
});

/**
 * Internal helper to execute the fetch against Qwen's backend with retry rotation.
 */
async function fetchWithRotation(authManager: AuthManager, reqBody: ChatCompletionRequest, conversationId?: string) {
	let attempts = 0;
	while (attempts < MULTI_ACCOUNT_CONFIG.MAX_ACCOUNT_RETRY_ATTEMPTS) {
		if (attempts > 0) {
			await authManager.initializeAuth({ skipAccountRotation: true });
		}

		const resourceUrl = authManager.getCurrentResourceUrl();
		const targetUrl = `https://${resourceUrl}/v1/chat/completions`;
		const token = authManager.getAccessToken();

		const headers = {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			"User-Agent": "QwenCode/1.0.0 (node; workers)",
			"X-DashScope-CacheControl": "enable",
			"X-DashScope-UserAgent": "QwenCode/1.0.0 (node; workers)",
			"X-DashScope-AuthType": "qwen-oauth"
		};

		const response = await fetch(targetUrl, {
			method: "POST",
			headers,
			body: JSON.stringify(reqBody)
		});

		// 429 Rate Limit Handling Strategy
		if ((response.status === 429 || response.status === 503) && authManager.isMultiAccount()) {
			console.log(`Rate limit hit on account ${authManager.getCurrentAccountIndex()}.`);
			await authManager.markAccountRateLimited(authManager.getCurrentAccountIndex());
			
			if (attempts === MULTI_ACCOUNT_CONFIG.MAX_ACCOUNT_RETRY_ATTEMPTS - 1) {
				console.warn(`Max retries reached. Returning 429.`);
				return response;
			}
			
			attempts++;
			console.log(`Retrying request...`);

			if (conversationId) {
				const newAccountIndex = await authManager.getAccountForConversation(conversationId);
				authManager.setCurrentAccount(newAccountIndex);
			} else {
				await authManager.rotateToNextAccount();
			}
			continue;
		}

		// 401 Unauthorized Handling Strategy (Token expired mid-flight)
		if (response.status === 401 && attempts === 0) {
			console.log(`401 Unauthorized hit. Clearing token cache and trying one more time...`);
			await authManager.clearTokenCache();
			attempts++;
			continue;
		}

		// Mark account healthy on success
		if (response.ok && authManager.isMultiAccount()) {
			await authManager.markAccountHealthy();
		}

		return response;
	}

	throw new Error("Max retry attempts reached");
}

/**
 * Handle chat completions
 * This acts as a thin proxy for Qwen's native OpenAI-compatible API.
 */
OpenAIRoute.post("/chat/completions", async (c) => {
	try {
		// 1. Parse and validate request
		const body = (await c.req.json()) as ChatCompletionRequest;

		if (!body.model) {
			return c.json(
				{
					error: {
						message: "You must provide a model parameter",
						type: "invalid_request_error",
						param: "model",
						code: null
					}
				},
				400
			);
		}

		// Map aliases or default if needed
		let mappedModel = body.model;
		if (!isValidModel(mappedModel)) {
			console.log(`Warning: Unknown model '${mappedModel}', falling back to ${DEFAULT_MODEL}`);
			mappedModel = DEFAULT_MODEL;
			body.model = mappedModel; // Update the body for the passthrough
		}

		if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
			return c.json(
				{
					error: {
						message: "You must provide a messages array with at least one message",
						type: "invalid_request_error",
						param: "messages",
						code: null
					}
				},
				400
			);
		}

		// 2. Initialize Auth
		const authManager = new AuthManager(c.env);
		await authManager.loadAccounts();

		let conversationId: string | undefined;

		if (authManager.isMultiAccount()) {
			conversationId = await generateConversationId(body.messages);
			const accountIndex = await authManager.getAccountForConversation(conversationId);
			authManager.setCurrentAccount(accountIndex);
			await authManager.initializeAuth({ skipAccountRotation: true });
		} else {
			await authManager.initializeAuth();
		}

		const accountId = authManager.getCurrentAccountId();

		console.log(`Processing chat request using model: ${mappedModel} on account: ${accountId}`);

		// 3. Execute Passthrough Request to Qwen
		const qwenResponse = await fetchWithRotation(authManager, body, conversationId);

		// Handle underlying API errors
		if (!qwenResponse.ok) {
			const errorText = await qwenResponse.text();
			console.error(`Qwen API error (${qwenResponse.status}):`, errorText);

			// Try to parse the error as JSON to pass it through cleanly
			try {
				const errorJson = JSON.parse(errorText);
				return c.json(errorJson, qwenResponse.status as 400 | 401 | 403 | 404 | 429 | 500 | 503);
			} catch {
				return c.json(
					{
						error: {
							message: `Qwen API returned an error: ${errorText}`,
							type: "api_error",
							status: qwenResponse.status
						}
					},
					qwenResponse.status as 400 | 401 | 403 | 404 | 429 | 500 | 503
				);
			}
		}

		// 4. Return the Response (Streaming or Static)
		// Since Qwen natively streams SSE, we can pipe their body directly to our response body,
		// copying over necessary headers naturally without any chunk transformations!

		const responseHeaders = new Headers();

		// Copy relevant headers from Qwen response
		qwenResponse.headers.forEach((value, key) => {
			// Keep content-type (which dictates stream vs json)
			if (key.toLowerCase() === "content-type") {
				responseHeaders.set(key, value);
			}
		});

		// Add standard CORS/Stream headers
		if (body.stream) {
			responseHeaders.set("Cache-Control", "no-cache");
			responseHeaders.set("Connection", "keep-alive");
		}

		return new Response(qwenResponse.body, {
			status: qwenResponse.status,
			headers: responseHeaders
		});
	} catch (error: unknown) {
		console.error("Chat completion error:", error);
		const errorMessage = error instanceof Error ? error.message : String(error);

		if (errorMessage.includes("Token refresh in progress")) {
			return c.json(
				{
					error: {
						message: "Token refresh in progress by another request. Please try again shortly.",
						type: "rate_limit_error",
						param: null,
						code: "rate_limit_exceeded"
					}
				},
				429
			);
		}

		if (errorMessage.includes("All accounts are rate-limited")) {
			return c.json(
				{
					error: {
						message: "All configured Qwen accounts are currently rate-limited. Please wait 60 seconds and try again.",
						type: "rate_limit_error",
						param: null,
						code: "rate_limit_exceeded"
					}
				},
				429
			);
		}

		return c.json(
			{
				error: {
					message: `An error occurred while processing your request: ${errorMessage}`,
					type: "server_error",
					param: null,
					code: null
				}
			},
			500
		);
	}
});
