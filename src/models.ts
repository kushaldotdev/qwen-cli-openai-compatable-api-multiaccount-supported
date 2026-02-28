import { ModelInfo } from "./types";

// --- Qwen OAuth Models ---
// Source of truth: packages/core/src/models/constants.ts in the Qwen Code CLI repo
// The Qwen OAuth tier exposes a single model alias: "coder-model"
// which resolves server-side to the current best coding model (currently Qwen 3.5 Plus).
export const qwenCliModels: Record<string, ModelInfo> = {
	"coder-model": {
		maxTokens: 65536, // 64K output — source: tokenLimits.ts OUTPUT_PATTERNS coder-model
		contextWindow: 1_048_576, // 1M input  — source: tokenLimits.ts PATTERNS coder-model
		supportsImages: true, // vision: true — source: constants.ts QWEN_OAUTH_MODELS capabilities
		supportsPromptCache: false,
		inputPrice: 0,
		outputPrice: 0,
		description: "Qwen 3.5 Plus — hybrid model with leading coding performance, 1M context, 64K output, vision-capable",
		thinking: false
	}
};

// --- Default Model ---
// Mirrors: packages/core/src/config/models.ts DEFAULT_QWEN_MODEL = 'coder-model'
export const DEFAULT_MODEL = "coder-model";

// --- Helper Functions ---
export function getModelInfo(modelId: string): ModelInfo | null {
	return qwenCliModels[modelId] || null;
}

export function getAllModelIds(): string[] {
	return Object.keys(qwenCliModels);
}

export function isValidModel(modelId: string): boolean {
	return modelId in qwenCliModels;
}
