import { Hono } from "hono";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";

import { OpenAIRoute } from "./routes/openai";
import { DebugRoute } from "./routes/debug";
import { openAIApiKeyAuth } from "./middlewares/auth";
import { AuthManager } from "./auth";
import { Env } from "./types";

const app = new Hono();

// Global middleware
app.use("*", logger());
app.use("*", prettyJSON());
app.use("*", openAIApiKeyAuth);

// Health check and basic info
app.get("/", (c) => {
	return c.json({
		name: "qwen-cli-worker",
		version: "1.0.0",
		description: "Alibaba Qwen models via OAuth, providing an OpenAI-compatible API endpoint.",
		documentation: "https://github.com/kushaldotdev/qwen-cli-openai-compatable-api-multiaccount-supported",
		status: "operational"
	});
});

// Route registration
app.route("/v1", OpenAIRoute);
app.route("/v1/debug", DebugRoute);

// Catch-all route for unmatched paths
app.notFound((c) => {
	return c.json(
		{
			error: {
				message: `Route ${c.req.method} ${c.req.path} not found. Please use /v1/... endpoints.`,
				type: "invalid_request_error",
				param: null,
				code: "invalid_route"
			}
		},
		404
	);
});

export default {
	fetch: app.fetch,
	// Cron trigger handler to keep refresh tokens alive
	scheduled: async (event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
		console.log(`Cron triggered at ${new Date(event.scheduledTime).toISOString()}`);
		const authManager = new AuthManager(env);
		await authManager.keepAliveAllAccounts();
	}
};
