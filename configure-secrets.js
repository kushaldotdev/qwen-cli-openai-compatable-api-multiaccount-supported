const fs = require('fs');
const { spawn } = require('child_process');
const path = require('path');

const DOT_DEV_VARS = path.join(__dirname, '.dev.vars');
const QWEN_JSON_FILE = path.join(__dirname, "qwen_oauth_creds.json");

// Read and parse .dev.vars
let secrets = {};
if (fs.existsSync(DOT_DEV_VARS)) {
	const content = fs.readFileSync(DOT_DEV_VARS, "utf-8");
	const lines = content.split(/\r?\n/);

	lines.forEach((line) => {
		line = line.trim();
		if (!line || line.startsWith("#")) return;

		// Find the first '=' to split key and value
		const equalsIndex = line.indexOf("=");
		if (equalsIndex === -1) return;

		const key = line.substring(0, equalsIndex).trim();
		let value = line.substring(equalsIndex + 1).trim();

		// Remove quotes if present
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.substring(1, value.length - 1);
		}

		secrets[key] = value;
	});
} else {
	console.warn(".dev.vars file not found, will rely on other sources if available.");
}

// Check for separate Qwen JSON file (overrides .dev.vars value)
if (fs.existsSync(QWEN_JSON_FILE)) {
	console.log("Found qwen_oauth_creds.json, using its content for QWEN_SERVICE_ACCOUNT.");
	try {
		const qwenContent = fs.readFileSync(QWEN_JSON_FILE, "utf-8");
		// Validate JSON
		JSON.parse(qwenContent);
		// Minify it to ensure it fits in a secret
		secrets["QWEN_SERVICE_ACCOUNT"] = JSON.stringify(JSON.parse(qwenContent));
	} catch (e) {
		console.error("Error parsing qwen_oauth_creds.json:", e.message);
	}
}

const KEYS_TO_UPLOAD = ["QWEN_SERVICE_ACCOUNT", "OPENAI_API_KEY", "ENABLE_MULTI_ACCOUNT"];

async function uploadSecrets() {
	console.log("Starting secret configuration for Cloudflare Workers...");

	if (Object.keys(secrets).length === 0) {
		console.error("No secrets found in .dev.vars or qwen_oauth_creds.json!");
		process.exit(1);
	}

	for (const key of KEYS_TO_UPLOAD) {
		if (secrets[key]) {
			console.log(`\nUploading secret: ${key}...`);
			await new Promise((resolve, reject) => {
				// Use shell: true for Windows compat
				const child = spawn("npx", ["wrangler", "secret", "put", key], {
					stdio: ["pipe", "inherit", "inherit"],
					shell: true
				});

				child.stdin.write(secrets[key]);
				child.stdin.end();

				child.on("close", (code) => {
					if (code === 0) {
						console.log(`✅ Successfully uploaded ${key}`);
						resolve();
					} else {
						console.error(`❌ Failed to upload ${key}`);
						// Don't reject, just continue to try others
						resolve();
					}
				});

				child.on("error", (err) => {
					console.error(`❌ Error uploading ${key}:`, err);
					resolve();
				});
			});
		} else {
			console.log(`⚠️  Skipping ${key} (value not found in .dev.vars)`);
		}
	}
	console.log("\n✨ Configuration complete!");
}

uploadSecrets().catch(err => console.error('Unexpected error:', err));
