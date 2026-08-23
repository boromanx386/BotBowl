// ======================================================================
// llm-client.js — Tauri invoke wrapper for LLM API calls
// ======================================================================
// Instead of fetch() to a proxy, we call the Rust backend via Tauri's
// invoke(). Rust does the HTTP request server-side — no CORS, no proxy.
// The API key never touches the browser JS context in transit.

// Lazy access to Tauri's invoke — avoids crashing at module import time
// if window.__TAURI__ isn't ready yet (or withGlobalTauri is off).
function getInvoke() {
    const w = window;
    if (w.__TAURI__ && w.__TAURI__.core && w.__TAURI__.core.invoke) {
        return w.__TAURI__.core.invoke;
    }
    throw new Error('Tauri API not available. Make sure withGlobalTauri is enabled in tauri.conf.json.');
}

/**
 * Calls an OpenAI-compatible chat completions endpoint via the Rust backend.
 *
 * @param {string} endpoint - Base URL (e.g. https://opencode.ai/zen/go/v1)
 * @param {string} apiKey - API key (sent as Bearer token by Rust)
 * @param {string} model - Model name
 * @param {Array} messages - Array of {role, content} message objects
 * @returns {Promise<string>} The response content string
 */
export async function llmChat(endpoint, apiKey, model, messages) {
    const invoke = getInvoke();
    return await invoke('llm_chat', {
        endpoint,
        apiKey,
        model,
        messages,
    });
}

/**
 * Saves a config key-value pair to the local Tauri store.
 * @param {string} key
 * @param {string} value
 */
export async function saveConfig(key, value) {
    const invoke = getInvoke();
    return await invoke('save_config', { key, value });
}

/**
 * Loads a config value from the local Tauri store.
 * @param {string} key
 * @returns {Promise<string|null>}
 */
export async function loadConfig(key) {
    const invoke = getInvoke();
    return await invoke('load_config', { key });
}

/**
 * Parses an LLM response string to extract direction and comment.
 * LLMs are unreliable at JSON, so we try multiple strategies.
 *
 * @param {string} content - Raw LLM response
 * @returns {{direction: string, comment: string}}
 */
export function parseLLMResponse(content) {
    // Strategy 1: Direct JSON parse
    try {
        const obj = JSON.parse(content);
        if (obj.direction) {
            return { direction: obj.direction.toLowerCase(), comment: obj.comment || '' };
        }
    } catch (e) { /* not pure JSON */ }

    // Strategy 2: Extract JSON object from text
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0]);
            if (obj.direction) {
                return { direction: obj.direction.toLowerCase(), comment: obj.comment || '' };
            }
        } catch (e) { /* extraction failed */ }
    }

    // Strategy 3: Keyword fallback
    const lower = content.toLowerCase();
    if (lower.includes('"up"') || lower.includes('direction: up') || lower.includes('move up'))
        return { direction: 'up', comment: content.substring(0, 100) };
    if (lower.includes('"down"') || lower.includes('direction: down') || lower.includes('move down'))
        return { direction: 'down', comment: content.substring(0, 100) };
    if (lower.includes('"stay"') || lower.includes('direction: stay') || lower.includes('hold'))
        return { direction: 'stay', comment: content.substring(0, 100) };

    return { direction: 'stay', comment: content.substring(0, 100) };
}
