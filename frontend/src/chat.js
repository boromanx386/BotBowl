// ======================================================================
// chat.js — Trash talk panel & conversation history
// ======================================================================

/** Chat message history for each player — last 3 comments, used as context */
const commentHistory = { a: [], b: [] };

/** Current model names for each player, set by setPlayerModels */
const currentModels = { a: '', b: '' };

/** Short display label: anthropic/claude-sonnet-4 → claude-sonnet-4 */
function shortModelName(name) {
    if (!name) return '';
    const slash = name.lastIndexOf('/');
    return slash >= 0 ? name.slice(slash + 1) : name;
}

/**
 * Updates the displayed model names for both players (scoreboards + status bar).
 * @param {string} modelA
 * @param {string} modelB
 */
export function setPlayerModels(modelA, modelB) {
    currentModels.a = modelA || '';
    currentModels.b = modelB || '';

    const shortA = shortModelName(currentModels.a) || 'Player A';
    const shortB = shortModelName(currentModels.b) || 'Player B';

    document.querySelectorAll('.player-model-a').forEach(el => {
        el.textContent = shortA;
        el.title = currentModels.a || shortA;
    });
    document.querySelectorAll('.player-model-b').forEach(el => {
        el.textContent = shortB;
        el.title = currentModels.b || shortB;
    });

    const statusModelA = document.getElementById('status-model-a');
    const statusModelB = document.getElementById('status-model-b');
    if (statusModelA) {
        statusModelA.textContent = shortA;
        statusModelA.title = currentModels.a || shortA;
    }
    if (statusModelB) {
        statusModelB.textContent = shortB;
        statusModelB.title = currentModels.b || shortB;
    }
}

const GAME_HEADER = {
    pong: { icon: '🏓', label: 'Pong' },
    tictactoe: { icon: '⭕', label: 'Tic-Tac-Toe' },
    battleship: { icon: '⚓', label: 'Battleship' },
    connect4: { icon: '🔴', label: 'Connect 4' },
    hangman: { icon: '✏️', label: 'Hangman' },
};

/**
 * Show match header strip above the scoreboard.
 * @param {string} game - pong | tictactoe | battleship | connect4
 * @param {string} rules - e.g. "first to 5", "best of 3"
 */
export function showMatchHeader(game, rules) {
    const header = document.getElementById('match-header');
    const gameEl = document.getElementById('match-header-game');
    const rulesEl = document.getElementById('match-header-rules');
    const tokensEl = document.getElementById('match-header-tokens');
    const info = GAME_HEADER[game] || { icon: '🎮', label: game };

    if (gameEl) gameEl.textContent = `${info.icon} ${info.label}`;
    if (rulesEl) rulesEl.textContent = rules || '';
    if (tokensEl) tokensEl.textContent = '~0 tokens';
    if (header) header.hidden = false;

    // Broadcast: LIVE badge on
    const badge = document.getElementById('match-live-badge');
    if (badge) badge.hidden = false;
}

/** Hide match header when returning to setup. */
export function hideMatchHeader() {
    const header = document.getElementById('match-header');
    if (header) header.hidden = true;
    const badge = document.getElementById('match-live-badge');
    if (badge) badge.hidden = true;
}

/** Update rules/detail line (e.g. "best of 3 · game 2"). */
export function updateMatchHeaderRules(rules) {
    const rulesEl = document.getElementById('match-header-rules');
    if (rulesEl && rules) rulesEl.textContent = rules;
}

function updateMatchHeaderTokens(total) {
    const tokensEl = document.getElementById('match-header-tokens');
    if (tokensEl) tokensEl.textContent = `~${total.toLocaleString()} tokens`;
}

/**
 * Gets the recent comments from a player for use as opponent context.
 * @param {string} player - 'a' or 'b'
 * @returns {string[]} Last 3 comments
 */
export function getRecentComments(player) {
    return [...commentHistory[player]];
}

/**
 * Records a comment in the player's history (keeps last 3).
 * @param {string} player
 * @param {string} comment
 */
export function recordComment(player, comment) {
    if (!comment) return;
    commentHistory[player].push(comment);
    if (commentHistory[player].length > 3) {
        commentHistory[player].shift();
    }
}

/**
 * Clears all comment history (new match).
 */
export function clearHistory() {
    commentHistory.a = [];
    commentHistory.b = [];
}

/**
 * Escapes HTML special characters to prevent XSS.
 */
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

/**
 * Adds a message to the chat/trash-talk panel.
 * @param {string} type - 'a', 'b', 'system', or 'error'
 * @param {string} message
 * @param {string} [move] - optional move direction
 * @param {string} [analysis] - optional short tactical note (Connect 4)
 */
export function addChatMessage(type, message, move, analysis) {
    const chatLog = document.getElementById('chat-log');
    if (!chatLog) return;

    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-msg chat-msg-${type}`;

    let html = '';
    if (type === 'a' || type === 'b') {
        const modelName = currentModels[type];
        const tag = type === 'a' ? 'A' : 'B';
        const labelText = modelName ? `[${tag}] ${shortModelName(modelName)}` : `[${tag}]`;
        html += `<div class="chat-player-label">${escapeHtml(labelText)}</div>`;
        if (analysis) html += `<div class="chat-analysis">${escapeHtml(analysis)}</div>`;
        html += `<div>${escapeHtml(message)}</div>`;
        if (move) html += `<div class="chat-move">→ ${move.toUpperCase()}</div>`;
    } else {
        html += `<div>${escapeHtml(message)}</div>`;
    }

    msgDiv.innerHTML = html;
    chatLog.appendChild(msgDiv);
    chatLog.scrollTop = chatLog.scrollHeight;

    while (chatLog.children.length > 100) {
        chatLog.removeChild(chatLog.firstChild);
    }
}

/** Updates the token counter display */
export function updateTokenCounter(total) {
    const el = document.getElementById('token-counter');
    if (el) el.textContent = `🔥 ~${total.toLocaleString()} tokens spent`;
    updateMatchHeaderTokens(total);
}

/** Updates status dots for both players */
export function updateStatusDots(statusA, statusB) {
    const dotClasses = {
        ready: { a: 'dot-ready-a', b: 'dot-ready-b' },
        thinking: { a: 'dot-thinking', b: 'dot-thinking' },
        error: { a: 'dot-error', b: 'dot-error' },
    };
    const statusTexts = { ready: 'Ready', thinking: 'Thinking...', error: 'Error' };

    const dotA = document.getElementById('dot-a');
    const dotB = document.getElementById('dot-b');
    const sA = document.getElementById('status-a');
    const sB = document.getElementById('status-b');

    const clsA = dotClasses[statusA] || dotClasses.ready;
    const clsB = dotClasses[statusB] || dotClasses.ready;

    if (dotA) dotA.className = `status-dot ${clsA.a}`;
    if (dotB) dotB.className = `status-dot ${clsB.b}`;
    if (sA) sA.textContent = statusTexts[statusA] || 'Ready';
    if (sB) sB.textContent = statusTexts[statusB] || 'Ready';

    // Broadcast: glow on the active/thinking player plate
    // Only target the VISIBLE game container (score-side exists per game)
    const visible = document.querySelector('.game-container:not([style*="display: none"])');
    const sideA = visible ? visible.querySelector('.score-side-a') : null;
    const sideB = visible ? visible.querySelector('.score-side-b') : null;
    if (sideA) {
        sideA.classList.toggle('plate-thinking', statusA === 'thinking');
        sideA.classList.toggle('plate-active', statusA === 'ready');
    }
    if (sideB) {
        sideB.classList.toggle('plate-thinking', statusB === 'thinking');
        sideB.classList.toggle('plate-active', statusB === 'ready');
    }
}

// --- Winner overlay (broadcast style) ---

/** Shows a fullscreen winner overlay. */
export function showWinnerOverlay({ title, score, detail }) {
    const overlay = document.getElementById('winner-overlay');
    if (!overlay) return;
    const t = document.getElementById('winner-overlay-title');
    const s = document.getElementById('winner-overlay-score');
    const d = document.getElementById('winner-overlay-detail');
    if (t) t.textContent = title || 'MATCH OVER';
    if (s) s.textContent = score || '';
    if (d) d.textContent = detail || '';
    overlay.hidden = false;
    // restart fade animation
    overlay.style.animation = 'none';
    void overlay.offsetWidth;
    overlay.style.animation = '';
}

/** Hides the winner overlay. */
export function hideWinnerOverlay() {
    const overlay = document.getElementById('winner-overlay');
    if (overlay) overlay.hidden = true;
}
