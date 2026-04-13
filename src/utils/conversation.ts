import { ChatMessage } from "../types";

/**
 * Generates a stable conversation ID from the messages array.
 * Uses the first user message as the fingerprint, handling complex content types safely.
 */
export async function generateConversationId(messages: ChatMessage[]): Promise<string> {
	// Find first user message (stable across tool calls in same conversation)
	const firstUserMsg = messages.find(m => m.role === "user");

	let bufferToHash: Uint8Array;
	if (!firstUserMsg) {
		// Fallback: use first message or timestamp if no user message exists
		const fallbackStr = messages.length > 0 ? JSON.stringify(messages[0]) : Date.now().toString();
		bufferToHash = new TextEncoder().encode(fallbackStr);
	} else {
		// Prepare string to hash, safely truncating extremely large inputs
		const maxHashLength = 10000;
		const messageToHash = JSON.stringify(firstUserMsg).slice(0, maxHashLength);
		bufferToHash = new TextEncoder().encode(messageToHash);
	}

	const hashBuffer = await crypto.subtle.digest("SHA-256", bufferToHash);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	const hash = hashArray
		.map(b => b.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 16);

	return `conv_${hash}`;
}
