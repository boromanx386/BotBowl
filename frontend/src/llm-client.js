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
 * @param {object} [opts] - Optional routing options
 * @param {string} [opts.openrouterProvider] - Comma-separated provider slugs for OpenRouter `provider.order`
 * @param {boolean} [opts.openrouterAllowFallbacks] - OpenRouter `provider.allow_fallbacks`
 * @param {string} [opts.sessionId] - Stable per-conversation id, sent as
 *   `x-opencode-session` to OpenCode Go (see openCodeSessionId below)
 * @returns {Promise<string>} The response content string
 */
export async function llmChat(endpoint, apiKey, model, messages, opts = {}) {
    const invoke = getInvoke();
    const provider = (opts.openrouterProvider || '').trim();
    const sessionId = String(opts.sessionId || '').trim();

    // Per-request timeout (ms). Guards against a stalled API freezing the game.
    // Defaults to 60000ms when not provided or not a finite number. Set to 0 to disable.
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 60000;

    const invokePromise = invoke('llm_chat', {
        endpoint,
        apiKey,
        model,
        messages,
        openrouterProvider: provider || null,
        openrouterAllowFallbacks: provider ? (opts.openrouterAllowFallbacks ?? false) : null,
        // Tauri maps this to the Rust `session_id` arg. Rust only attaches the
        // header for OpenCode Go endpoints, so other providers are unaffected.
        sessionId: sessionId || null,
    });

    // If the backend hangs past timeoutMs, reject so the caller's catch() runs
    // instead of the game freezing forever on a dead/unresponsive API.
    if (timeoutMs > 0) {
        const timeout = new Promise((_, reject) => {
            setTimeout(() => reject(new Error(`LLM request timed out after ${timeoutMs} ms`)), timeoutMs);
        });
        return await Promise.race([invokePromise, timeout]);
    }

    return await invokePromise;
}

// ======================================================================
// OpenCode Go session affinity
// ======================================================================
// OpenCode Go needs a stable session id per conversation in the
// `x-opencode-session` header. It uses it for routing and prompt caching, and
// rejects requests without it ("Request is missing x-opencode-session and
// cannot be routed efficiently"). https://opencode.ai/docs/go/#where-can-i-use-it
//
// One id is minted per app run, suffixed with the player + model, so each
// player's conversation with a given model keeps the same id for the whole
// match (prompt-cache hits) while Player A and Player B stay separate.
let appSessionId = null;

function getAppSessionId() {
    if (appSessionId) return appSessionId;
    const rng = globalThis.crypto;
    const token = rng && typeof rng.randomUUID === 'function'
        ? rng.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    appSessionId = `botbowl-${token}`;
    return appSessionId;
}

/**
 * Stable per-conversation session id for Player A/B.
 * @param {'a'|'b'} player
 * @param {object} config - Match config (uses modelA/modelB)
 * @returns {string}
 */
export function openCodeSessionId(player, config = {}) {
    const suffix = player === 'a' ? 'A' : 'B';
    const model = String(config[`model${suffix}`] || 'model')
        .replace(/[^A-Za-z0-9._-]/g, '-')
        .slice(0, 48);
    return `${getAppSessionId()}-${player}-${model}`;
}

/** Per-player call options from match config: OpenRouter routing + OpenCode session. */
export function openRouterOptsFromConfig(config, player) {
    const suffix = player === 'a' ? 'A' : 'B';
    return {
        openrouterProvider: config[`openrouterProvider${suffix}`] || '',
        openrouterAllowFallbacks: config[`openrouterAllowFallbacks${suffix}`] ?? false,
        // Ignored by non-OpenCode endpoints (Rust only attaches it for opencode.ai).
        sessionId: openCodeSessionId(player, config),
    };
}

/** Shared OpenRouter routing fields from setup DOM (spread into readConfigFromDOM). */
export function readOpenRouterRouting() {
    return {
        openrouterProviderA: document.getElementById('or-provider-a')?.value.trim() || '',
        openrouterProviderB: document.getElementById('or-provider-b')?.value.trim() || '',
        openrouterAllowFallbacksA: document.getElementById('or-fallbacks-a')?.checked ?? false,
        openrouterAllowFallbacksB: document.getElementById('or-fallbacks-b')?.checked ?? false,
    };
}

/**
 * Fetch OpenRouter upstream providers for a model (author/slug).
 * @returns {Promise<Array<{tag: string, name: string, pricing?: object}>>}
 */
export async function fetchOpenRouterProviders(model, apiKey) {
    const invoke = getInvoke();
    const raw = await invoke('openrouter_endpoints', { model, apiKey });
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const endpoints = data?.data?.endpoints || data?.endpoints || [];
    return endpoints.map(ep => ({
        tag: ep.tag || ep.provider_name || '',
        name: ep.provider_name || ep.name || ep.tag || '',
        pricing: ep.pricing,
    })).filter(ep => ep.tag);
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
 * Saves a completed match record to the local Tauri store.
 * @param {Object} matchData - { game, modelA, modelB, scoreA, scoreB, winner, tokensBurned, timestamp, ... }
 */
export async function saveMatchHistory(matchData) {
    const invoke = getInvoke();
    return await invoke('save_match', { matchData: JSON.stringify(matchData) });
}

/**
 * Loads all saved match records from the local Tauri store.
 * @returns {Promise<Array>}
 */
export async function loadMatchHistory() {
    const invoke = getInvoke();
    const result = await invoke('load_matches');
    const arr = typeof result === 'string' ? JSON.parse(result) : result;
    // Each element is a JSON string — parse it into an object
    return Array.isArray(arr)
        ? arr.map(item => (typeof item === 'string' ? JSON.parse(item) : item))
        : [];
}

/**
 * Aggregates match history into a per-model leaderboard.
 * Winner field is "A" | "B" | "TIE". Mirror matches (same model both sides) are skipped for W/L.
 *
 * @param {Array} matches
 * @returns {Array<{model: string, wins: number, losses: number, ties: number, games: number, tokens: number, byGame: Object}>}
 */
export function computeLeaderboard(matches) {
    const stats = new Map();

    function ensure(model) {
        if (!stats.has(model)) {
            stats.set(model, {
                model,
                wins: 0,
                losses: 0,
                ties: 0,
                games: 0,
                tokens: 0,
                byGame: {},
            });
        }
        return stats.get(model);
    }

    function ensureGame(entry, game) {
        if (!entry.byGame[game]) entry.byGame[game] = { wins: 0, losses: 0, ties: 0 };
        return entry.byGame[game];
    }

    for (const m of matches || []) {
        const modelA = (m.modelA || '').trim() || '?';
        const modelB = (m.modelB || '').trim() || '?';
        const game = m.game || 'unknown';
        const tokens = Number(m.tokensBurned) || 0;
        const winner = String(m.winner || '').toUpperCase();

        // Mirror match: same model both sides — count tokens only, skip W/L
        if (modelA === modelB) {
            const entry = ensure(modelA);
            entry.tokens += tokens;
            continue;
        }

        const a = ensure(modelA);
        const b = ensure(modelB);
        a.games += 1;
        b.games += 1;
        a.tokens += Math.round(tokens / 2);
        b.tokens += Math.round(tokens / 2);

        const ga = ensureGame(a, game);
        const gb = ensureGame(b, game);

        if (winner === 'TIE' || winner === 'DRAW') {
            a.ties += 1;
            b.ties += 1;
            ga.ties += 1;
            gb.ties += 1;
        } else if (winner === 'A') {
            a.wins += 1;
            b.losses += 1;
            ga.wins += 1;
            gb.losses += 1;
        } else if (winner === 'B') {
            b.wins += 1;
            a.losses += 1;
            gb.wins += 1;
            ga.losses += 1;
        }
    }

    return Array.from(stats.values())
        .map(e => {
            const decided = e.wins + e.losses;
            return {
                ...e,
                winRate: decided > 0 ? e.wins / decided : 0,
            };
        })
        .sort((x, y) => {
            if (y.wins !== x.wins) return y.wins - x.wins;
            if (y.winRate !== x.winRate) return y.winRate - x.winRate;
            if (y.games !== x.games) return y.games - x.games;
            return x.model.localeCompare(y.model);
        });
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

/**
 * Parses an LLM response for Tic-Tac-Toe — extracts move (0-8) and comment.
 * Validates that the move is a valid, empty cell.
 *
 * @param {string} content - Raw LLM response
 * @param {Array} board - Current board state (9 cells)
 * @returns {{move: number|null, comment: string}}
 */
export function parseTTTResponse(content, board) {
    // Strategy 1: Direct JSON parse
    try {
        const obj = JSON.parse(content);
        if (obj.move !== undefined && obj.move !== null) {
            const move = parseInt(obj.move);
            if (!isNaN(move) && move >= 0 && move <= 8 && board[move] === null) {
                return { move, comment: obj.comment || '' };
            }
        }
    } catch (e) { /* not pure JSON */ }

    // Strategy 2: Extract JSON object from text
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0]);
            if (obj.move !== undefined && obj.move !== null) {
                const move = parseInt(obj.move);
                if (!isNaN(move) && move >= 0 && move <= 8 && board[move] === null) {
                    return { move, comment: obj.comment || '' };
                }
            }
        } catch (e) { /* extraction failed */ }
    }

    // Strategy 3: Find a number 0-8 that refers to an empty cell
    // Look for "move": N or "position": N or just a standalone number
    const moveMatch = content.match(/(?:move|position)["\s:]+(\d)/i);
    if (moveMatch) {
        const move = parseInt(moveMatch[1]);
        if (!isNaN(move) && move >= 0 && move <= 8 && board[move] === null) {
            return { move, comment: content.substring(0, 100) };
        }
    }

    // Strategy 4: Find any number 0-8 that's an empty cell
    const allNumbers = content.match(/\d/g);
    if (allNumbers) {
        for (const n of allNumbers) {
            const move = parseInt(n);
            if (move >= 0 && move <= 8 && board[move] === null) {
                return { move, comment: content.substring(0, 100) };
            }
        }
    }

    // No valid move found
    return { move: null, comment: content.substring(0, 100) };
}

/**
 * Parses an LLM response for Connect 4 — extracts a column (0-6), comment, and optional analysis.
 * Validates that the column is not full. Strips board-analysis dumps from comments.
 *
 * @param {string} content - Raw LLM response
 * @param {number[]} legalColumns - Columns that still have space
 * @returns {{column: number|null, comment: string, analysis: string}}
 */
export function parseConnect4Response(content, legalColumns) {
    const legal = new Set(legalColumns);

    const accept = (col, comment, analysis) => {
        const n = parseInt(col, 10);
        if (!isNaN(n) && legal.has(n)) {
            return {
                column: n,
                comment: sanitizeTrashTalk(comment || ''),
                analysis: sanitizeAnalysis(analysis || ''),
            };
        }
        return null;
    };

    // Prefer the LAST JSON-looking object that mentions column/col/move (models often ramble then JSON)
    const jsonObjects = content.match(/\{[^{}]*\}/g) || [];
    for (let i = jsonObjects.length - 1; i >= 0; i--) {
        try {
            const obj = JSON.parse(jsonObjects[i]);
            for (const key of ['column', 'col', 'move']) {
                if (obj[key] !== undefined && obj[key] !== null) {
                    const hit = accept(obj[key], obj.comment || '', obj.analysis || obj.reason || '');
                    if (hit) return hit;
                }
            }
        } catch (e) { /* keep looking */ }
    }

    // Full-content JSON (handles pretty-printed / multi-line)
    try {
        const obj = JSON.parse(content.trim());
        for (const key of ['column', 'col', 'move']) {
            if (obj[key] !== undefined && obj[key] !== null) {
                const hit = accept(obj[key], obj.comment || '', obj.analysis || obj.reason || '');
                if (hit) return hit;
            }
        }
    } catch (e) { /* not pure JSON */ }

    // Keyword — "column 3" / "col: 2" / "drop in 4"
    const kwMatch = content.match(/(?:column|col|drop|play|move)["\s:=#-]*([0-6])/i);
    if (kwMatch) {
        const hit = accept(kwMatch[1], '', '');
        if (hit) return hit;
    }

    // Last standalone digit 0-6 that is legal (prefer end of response)
    const allNumbers = [...content.matchAll(/\b([0-6])\b/g)];
    for (let i = allNumbers.length - 1; i >= 0; i--) {
        const hit = accept(allNumbers[i][1], '', '');
        if (hit) return hit;
    }

    return { column: null, comment: '', analysis: '' };
}

/** Short tactical note for the chat panel (not trash talk). */
export function sanitizeAnalysis(text) {
    if (!text || typeof text !== 'string') return '';
    let c = text.trim().replace(/\s+/g, ' ');
    if (/let me analyze|current board|legal columns|row\s*[0-5]\s*:/i.test(c)) return '';
    if (c.length > 200) c = c.slice(0, 197) + '…';
    return c;
}

/**
 * Keeps short trash talk; drops board dumps / chain-of-thought that models leak into "comment".
 */
export function sanitizeTrashTalk(comment) {
    if (!comment || typeof comment !== 'string') return '';
    let c = comment.trim();

    // Strip markdown fences / board ASCII
    c = c.replace(/```[\s\S]*?```/g, '').trim();

    const looksLikeAnalysis =
        /let me analyze/i.test(c) ||
        /board (state|carefully|is)/i.test(c) ||
        /row\s*[0-5]\s*:/i.test(c) ||
        /current board/i.test(c) ||
        /legal columns/i.test(c) ||
        /[RY]\s*[.\s]*[RY.\s]{8,}/i.test(c) ||
        (c.match(/[RY.]/g) || []).length > 12 ||
        c.includes('0 1 2 3 4 5 6');

    if (looksLikeAnalysis) return '';

    // Prefer a quoted short phrase if present
    const quoted = c.match(/"([^"]{3,120})"/);
    if (quoted && !sanitizeTrashTalkLooksBad(quoted[1])) return quoted[1].trim();

    // Truncate to ~2 short sentences
    c = c.replace(/\s+/g, ' ').trim();
    if (c.length > 160) c = c.slice(0, 157) + '…';
    return c;
}

function sanitizeTrashTalkLooksBad(s) {
    return /let me analyze|row\s*[0-5]|0 1 2 3 4 5 6/i.test(s);
}

/**
 * Parses an LLM response for Battleship — extracts a shot coordinate (A1-E5)
 * and comment. Validates that the coordinate is a valid, not-yet-shot cell.
 *
 * Late-game models often restate already-shot cells in reasoning; we scan
 * ALL coordinate candidates and prefer the last valid unshot one / JSON.
 *
 * @param {string} content - Raw LLM response
 * @param {Array} tracking - The shooter's tracking grid (25 cells; null = unshot)
 * @returns {{coord: string|null, comment: string}}
 */
export function parseBattleshipResponse(content, tracking) {
    const ROWS = 'ABCDE';
    const COLS = '12345';

    const coordToIndex = (coord) => {
        if (typeof coord !== 'string') return -1;
        const c = coord.trim().toUpperCase().replace(/[-\s]/g, '');
        let m = c.match(/^([A-E])([1-5])$/);
        if (m) return ROWS.indexOf(m[1]) * 5 + (parseInt(m[2]) - 1);
        m = c.match(/^([1-5])([A-E])$/);
        if (m) return ROWS.indexOf(m[2]) * 5 + (parseInt(m[1]) - 1);
        return -1;
    };

    const toCoord = (idx) => ROWS[Math.floor(idx / 5)] + COLS[idx % 5];
    const isValidCell = (idx) => idx >= 0 && idx < 25 && tracking[idx] === null;

    const accept = (raw, comment) => {
        const idx = coordToIndex(String(raw));
        if (!isValidCell(idx)) return null;
        return { coord: toCoord(idx), comment: sanitizeTrashTalk(comment || '') };
    };

    // 1) Prefer LAST JSON object that has a valid unshot coord
    const jsonObjects = content.match(/\{[^{}]*\}/g) || [];
    for (let i = jsonObjects.length - 1; i >= 0; i--) {
        try {
            const obj = JSON.parse(jsonObjects[i]);
            for (const key of ['coord', 'coordinate', 'shot', 'target', 'cell', 'move']) {
                if (obj[key] !== undefined && obj[key] !== null) {
                    const hit = accept(obj[key], obj.comment || '');
                    if (hit) return hit;
                }
            }
        } catch (e) { /* keep looking */ }
    }

    // 2) Full-content JSON
    try {
        const obj = JSON.parse(content.trim());
        for (const key of ['coord', 'coordinate', 'shot', 'target', 'cell', 'move']) {
            if (obj[key] !== undefined && obj[key] !== null) {
                const hit = accept(obj[key], obj.comment || '');
                if (hit) return hit;
            }
        }
    } catch (e) { /* not pure JSON */ }

    // 3) Keyword near a coord — try every match, prefer last valid
    const kwMatches = [...content.matchAll(/(?:coord|coordinate|shot|attack|fire|target|aim)["\s:=#-]*([A-Ea-e][1-5]|[1-5][A-Ea-e])/gi)];
    for (let i = kwMatches.length - 1; i >= 0; i--) {
        const hit = accept(kwMatches[i][1], '');
        if (hit) return hit;
    }

    // 4) ALL coordinate-like tokens — prefer the LAST valid unshot one
    //    (early mentions are usually board dumps of already-shot cells)
    const allCoords = [...content.matchAll(/\b([A-Ea-e][1-5]|[1-5][A-Ea-e])\b/g)];
    for (let i = allCoords.length - 1; i >= 0; i--) {
        const hit = accept(allCoords[i][1], '');
        if (hit) return hit;
    }

    return { coord: null, comment: '' };
}

/**
 * Parses an LLM response for Hangman wordmaster — extracts the secret word.
 * Validates it's 4-8 lowercase letters.
 *
 * @param {string} content - Raw LLM response
 * @returns {{word: string|null, comment: string}}
 */
export function parseHangmanWordResponse(content) {
    // Strategy 1: JSON
    try {
        const obj = JSON.parse(content);
        if (obj.word) {
            const w = String(obj.word).toLowerCase().replace(/[^a-z]/g, '');
            if (w.length >= 4 && w.length <= 8) return { word: w, comment: obj.comment || '' };
        }
    } catch (e) { /* not pure JSON */ }

    // Strategy 2: Extract JSON object
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0]);
            if (obj.word) {
                const w = String(obj.word).toLowerCase().replace(/[^a-z]/g, '');
                if (w.length >= 4 && w.length <= 8) return { word: w, comment: obj.comment || '' };
            }
        } catch (e) { /* extraction failed */ }
    }

    // Strategy 3: find a quoted word or standalone word token
    const quoted = content.match(/"([a-zA-Z]{4,8})"/);
    if (quoted) return { word: quoted[1].toLowerCase(), comment: content.substring(0, 100) };

    // Strategy 4: any 4-8 letter lowercase word
    const wordMatch = content.match(/\b([a-z]{4,8})\b/);
    if (wordMatch) return { word: wordMatch[1], comment: content.substring(0, 100) };

    return { word: null, comment: content.substring(0, 100) };
}

/**
 * Parses an LLM response for Hangman's letter guess — extracts a single letter.
 * Rejects letters already tried.
 *
 * @param {string} content - Raw LLM response
 * @param {string[]} tried - Letters already guessed (found + wrong)
 * @returns {{letter: string|null, comment: string}}
 */
export function parseHangmanLetterResponse(content, tried) {
    const triedSet = new Set((tried || []).map(l => l.toLowerCase()));

    const accept = (raw) => {
        const m = String(raw).toLowerCase().match(/[a-z]/);
        if (!m) return null;
        const letter = m[0];
        if (triedSet.has(letter)) return null;
        return letter;
    };

    // Strategy 1: JSON
    try {
        const obj = JSON.parse(content);
        if (obj.letter !== undefined && obj.letter !== null) {
            const letter = accept(obj.letter);
            if (letter) return { letter, comment: obj.comment || '' };
        }
    } catch (e) { /* not pure JSON */ }

    // Strategy 2: JSON object from text
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0]);
            if (obj.letter !== undefined && obj.letter !== null) {
                const letter = accept(obj.letter);
                if (letter) return { letter, comment: obj.comment || '' };
            }
        } catch (e) { /* extraction failed */ }
    }

    // Strategy 3: keyword "letter": x or "guess": x
    const kwMatch = content.match(/(?:letter|guess|char)["\s:=#-]*([a-zA-Z])/i);
    if (kwMatch) {
        const letter = accept(kwMatch[1]);
        if (letter) return { letter, comment: content.substring(0, 100) };
    }

    // Strategy 4: first single letter token not tried
    const allLetters = content.match(/\b([a-zA-Z])\b/g);
    if (allLetters) {
        for (const l of allLetters) {
            const letter = accept(l);
            if (letter) return { letter, comment: content.substring(0, 100) };
        }
    }

    return { letter: null, comment: content.substring(0, 100) };
}

/**
 * Parses an LLM response for Hangman's whole-word guess — extracts the word.
 *
 * @param {string} content - Raw LLM response
 * @returns {{word: string|null, comment: string}}
 */
export function parseHangmanWordGuessResponse(content) {
    // Strategy 0: explicit "no guess" (model not confident) — {"guess": null} / "skip" / "pass"
    const isSkip = (v) => v === null || v === false || v === '' || /^(null|none|skip|pass|no guess|not confident|n\/a)$/i.test(String(v).trim());
    try {
        const obj = JSON.parse(content);
        const g = obj.guess !== undefined ? obj.guess : obj.word;
        if (isSkip(g)) return { word: null, comment: obj.comment || '' };
    } catch (e) { /* not pure JSON */ }

    // If the model explicitly declines in prose, don't extract a word from it
    if (/(not confident|not sure|skip|pass on|no guess|hold off)/i.test(content)) {
        return { word: null, comment: content.substring(0, 100) };
    }

    // Strategy 1: JSON
    try {
        const obj = JSON.parse(content);
        if (obj.guess || obj.word) {
            const w = String(obj.guess || obj.word).toLowerCase().replace(/[^a-z]/g, '');
            if (w.length >= 2) return { word: w, comment: obj.comment || '' };
        }
    } catch (e) { /* not pure JSON */ }

    // Strategy 2: JSON object from text
    const jsonMatch = content.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0]);
            const g = obj.guess !== undefined ? obj.guess : obj.word;
            if (isSkip(g)) return { word: null, comment: obj.comment || '' };
            if (obj.guess || obj.word) {
                const w = String(obj.guess || obj.word).toLowerCase().replace(/[^a-z]/g, '');
                if (w.length >= 2) return { word: w, comment: obj.comment || '' };
            }
        } catch (e) { /* extraction failed */ }
    }

    // Strategy 3: quoted word
    const quoted = content.match(/"([a-zA-Z]{2,})"/);
    if (quoted) return { word: quoted[1].toLowerCase(), comment: content.substring(0, 100) };

    // Strategy 4: standalone lowercase word
    const wordMatch = content.match(/\b([a-z]{2,})\b/);
    if (wordMatch) return { word: wordMatch[1], comment: content.substring(0, 100) };

    return { word: null, comment: content.substring(0, 100) };
}
