// ======================================================================
// chat.js — Trash talk panel & conversation history
// ======================================================================

/** Chat message history for each player — last 3 comments, used as context */
const commentHistory = { a: [], b: [] };

/** Current model names for each player, set by setPlayerModels */
const currentModels = { a: '', b: '' };

/**
 * Updates the displayed model names for both players.
 * @param {string} modelA
 * @param {string} modelB
 */
export function setPlayerModels(modelA, modelB) {
    currentModels.a = modelA || '';
    currentModels.b = modelB || '';
    const elA = document.getElementById('player-model-a');
    const elB = document.getElementById('player-model-b');
    if (elA) elA.textContent = currentModels.a;
    if (elB) elB.textContent = currentModels.b;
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
 */
export function addChatMessage(type, message, move) {
    const chatLog = document.getElementById('chat-log');
    if (!chatLog) return;

    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-msg chat-msg-${type}`;

    let html = '';
    if (type === 'a' || type === 'b') {
        const modelName = currentModels[type];
        const label = type === 'a' ? 'PLAYER A' : 'PLAYER B';
        const labelText = modelName ? `${label} (${modelName})` : label;
        html += `<div class="chat-player-label">${escapeHtml(labelText)}</div>`;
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
}

/** Updates status dots for both players */
export function updateStatusDots(statusA, statusB) {
    const dotClasses = { ready: 'dot-ready', thinking: 'dot-thinking', error: 'dot-error' };
    const statusTexts = { ready: 'Ready', thinking: 'Thinking...', error: 'Error' };

    const dotA = document.getElementById('dot-a');
    const dotB = document.getElementById('dot-b');
    const sA = document.getElementById('status-a');
    const sB = document.getElementById('status-b');

    if (dotA) dotA.className = `status-dot ${dotClasses[statusA] || 'dot-ready'}`;
    if (dotB) dotB.className = `status-dot ${dotClasses[statusB] || 'dot-ready'}`;
    if (sA) sA.textContent = statusTexts[statusA] || 'Ready';
    if (sB) sB.textContent = statusTexts[statusB] || 'Ready';
}
