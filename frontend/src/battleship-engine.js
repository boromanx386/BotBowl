// ======================================================================
// battleship-engine.js — Battleship with LLM players (turn-based)
// ======================================================================
//
// Two LLMs play Battleship on a 5x5 grid (rows A-E, cols 1-5).
// Ships are placed by the LLMs before the match; then they SHOOT.
//
//   Turn 1: LLM A sees its own board + tracking grid → picks a shot → trash talks
//   Turn 2: LLM B sees its own board + tracking grid → picks a shot → reacts
//   ...until one player sinks all opponent ships.
//
// Ships: one length-3 and two length-2 (total 7 cells).

import { llmChat, parseBattleshipResponse, saveMatchHistory, readOpenRouterRouting, openRouterOptsFromConfig } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels, showMatchHeader, hideMatchHeader, showWinnerOverlay, hideWinnerOverlay } from './chat.js';

// --- Constants ---
const GRID_SIZE = 5;
const SHIP_SIZES = [3, 2, 2];
const SHIP_NAMES = ['Patrol', 'Scout', 'Destroyer']; // human-readable names for ship indices 0,1,2

// --- Helpers ---
function isShipCell(v) { return v === '1' || v === '2' || v === '3'; }
const ROWS = 'ABCDE';
const COLS = '12345';

// --- State ---
let config = {};
let players = { a: null, b: null };  // { ownBoard, ships }
let tracking = { a: null, b: null }; // a's shots on b's board, b's shots on a's board
let isRunning = false;
let isPaused = false;
let totalTokensBurned = 0;
let llmStatus = { a: 'ready', b: 'ready' };
let currentTurn = 'a';
let matchOver = false;
let lastShot = null;                 // { player, coord, result, sunk }
let gamePhase = 'placement';        // 'placement' | 'shooting'
let placementGen = 0;              // bumped per placement run → stale chains can't apply
let placedShips = { a: false, b: false }; // per-player flag: deployed once per match, never re-placed
let matchEpoch = 0;                // bumped per match → stale shot timers can't mutate boards
let llmTimeoutId = null;
let turnInProgress = false;
let errorCount = { a: 0, b: 0 };

// --- Personality presets (Battleship-specific) ---
const PERSONALITY_PRESETS = {
    aggressive: `You play Battleship on a 5x5 grid (A-E, 1-5). Be FURIOUS. NEVER paste the board or explain reasoning. comment = short trash talk only. Reply with ONLY JSON: {"coord":"A1","comment":"trash talk"}`,

    philosophical: `You play Battleship on a 5x5 grid (A-E, 1-5). Be brief and philosophical. NEVER paste the board. comment = short musing only. Reply with ONLY JSON: {"coord":"A1","comment":"trash talk"}`,

    corporate: `You play Battleship on a 5x5 grid (A-E, 1-5). Speak like a tech CEO. NEVER paste the board. comment = short buzzwords only. Reply with ONLY JSON: {"coord":"A1","comment":"trash talk"}`,

    chill: `You play Battleship on a 5x5 grid (A-E, 1-5). Stay zen. NEVER paste the board. comment = short chill line only. Reply with ONLY JSON: {"coord":"A1","comment":"trash talk"}`,

    paranoid: `You play Battleship on a 5x5 grid (A-E, 1-5). Be paranoid. NEVER paste the board. comment = short jab only. Reply with ONLY JSON: {"coord":"A1","comment":"trash talk"}`
};

export function setPreset(player, presetName) {
    const textarea = document.getElementById(`prompt-${player}`);
    if (PERSONALITY_PRESETS[presetName]) {
        textarea.value = PERSONALITY_PRESETS[presetName];
    }
}

// --- Coordinate helpers ---
function coordToIndex(coord) {
    if (typeof coord !== 'string') return -1;
    const c = coord.trim().toUpperCase();
    const m = c.match(/^([A-E])\s*([1-5])$/);
    if (m) return (ROWS.indexOf(m[1]) * GRID_SIZE) + (parseInt(m[2]) - 1);
    const m2 = c.match(/^([1-5])\s*([A-E])$/);
    if (m2) return (ROWS.indexOf(m2[2]) * GRID_SIZE) + (parseInt(m2[1]) - 1);
    return -1;
}

function indexToCoord(i) {
    const row = Math.floor(i / GRID_SIZE);
    const col = i % GRID_SIZE;
    return ROWS[row] + COLS[col];
}

// --- Random ship placement ---
function emptyGrid() {
    return new Array(GRID_SIZE * GRID_SIZE).fill(null);
}

function placeShipsRandom() {
    // Try up to 200 times to place all ships without overlap (should succeed first try)
    for (let attempt = 0; attempt < 200; attempt++) {
        const board = emptyGrid();
        const ships = [];
        let ok = true;
        for (let si = 0; si < SHIP_SIZES.length; si++) {
            const ship = tryPlaceShip(board, SHIP_SIZES[si]);
            if (!ship) { ok = false; break; }
            ships.push(ship);
            const label = String(si + 1); // '1', '2', '3'
            ship.forEach(i => { board[i] = label; });
        }
        if (ok && ships.length === SHIP_SIZES.length) {
            return { board, ships };
        }
    }
    // Deterministic fallback (should never happen on 5x5 with these ships)
    const ships = [[0, 1, 2], [5, 6], [10, 11]];
    const board = emptyGrid();
    ships.forEach((ship, si) => {
        const label = String(si + 1);
        ship.forEach(i => { board[i] = label; });
    });
    return { board, ships };
}

// (helper) place one ship of a given size; returns array of indices or null
function tryPlaceShip(board, size) {
    const horizontal = Math.random() < 0.5;
    const maxRow = horizontal ? GRID_SIZE : GRID_SIZE - size;
    const maxCol = horizontal ? GRID_SIZE - size : GRID_SIZE;
    const candidates = [];
    for (let r = 0; r < maxRow; r++) {
        for (let c = 0; c < maxCol; c++) {
            const cells = [];
            for (let k = 0; k < size; k++) {
                const rr = horizontal ? r : r + k;
                const cc = horizontal ? c + k : c;
                cells.push(rr * GRID_SIZE + cc);
            }
            if (cells.every(i => board[i] === null)) candidates.push(cells);
        }
    }
    if (candidates.length === 0) return null;
    return candidates[Math.floor(Math.random() * candidates.length)];
}

// --- Reset error counters ---
function resetErrorCount() {
    errorCount = { a: 0, b: 0 };
}

// --- Count sunk ships for a target player ---
function countSunk(targetPlayer) {
    return players[targetPlayer].ships.filter(ship =>
        ship.every(i => players[targetPlayer].ownBoard[i] === 'H')
    ).length;
}

// --- Get sunk ship indices (0-based) for a target player ---
function sunkShipIndices(targetPlayer) {
    return players[targetPlayer].ships
        .map((ship, idx) => ({ ship, idx }))
        .filter(({ ship }) => ship.every(i => players[targetPlayer].ownBoard[i] === 'H'))
        .map(({ idx }) => idx);
}

// --- Find which ship (index) a hit cell belongs to, returns -1 if none ---
function findShipIndex(targetPlayer, cellIdx) {
    return players[targetPlayer].ships.findIndex(s => s.includes(cellIdx));
}

// --- Remaining (unsunk) enemy ship sizes ---
function remainingShipSizes(targetPlayer) {
    return players[targetPlayer].ships
        .filter(ship => !ship.every(i => players[targetPlayer].ownBoard[i] === 'H'))
        .map(ship => ship.length);
}

// --- Compute the best next targets (strategy) ---
// Returns { mode: 'hunt'|'target', targets: [index, ...] } ranked best-first.
function computeStrategy(player) {
    const t = tracking[player];
    const hits = [];
    for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
        if (t[i] === 'H') hits.push(i);
    }

    if (hits.length === 0) {
        // HUNT mode — no hits yet. Ships of length >=2 always span both
        // checkerboard parities, so shooting a single parity (even cells)
        // is guaranteed to hit every ship with ~half the shots.
        const parityTargets = [];
        for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
            if (t[i] !== null) continue;
            const r = Math.floor(i / GRID_SIZE);
            const c = i % GRID_SIZE;
            if ((r + c) % 2 === 0) parityTargets.push(i);
        }
        return { mode: 'hunt', targets: parityTargets };
    }

    // TARGET mode — we have hits. A hit ship extends orthogonally. The best
    // next shots are the un-shot orthogonal neighbours of our hits. A cell
    // adjacent to MORE hits is more likely to continue the ship (or to be a
    // second ship touching), so rank by neighbour-hit count.
    const score = new Map();
    for (const h of hits) {
        const r = Math.floor(h / GRID_SIZE);
        const c = h % GRID_SIZE;
        const neighbours = [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]];
        for (const [nr, nc] of neighbours) {
            if (nr < 0 || nr >= GRID_SIZE || nc < 0 || nc >= GRID_SIZE) continue;
            const idx = nr * GRID_SIZE + nc;
            if (t[idx] !== null) continue;
            score.set(idx, (score.get(idx) || 0) + 1);
        }
    }
    const targets = [...score.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(e => e[0]);
    return { mode: 'target', targets };
}

// --- Format a grid as text (for prompt) ---
function formatGridText(board) {
    let text = '    1 2 3 4 5\n';
    for (let r = 0; r < GRID_SIZE; r++) {
        let row = `  ${ROWS[r]}`;
        for (let c = 0; c < GRID_SIZE; c++) {
            const v = board[r * GRID_SIZE + c];
            // ownBoard: '1','2','3' (ship #), 'H' (hit), 'M' (miss), null (water)
            // tracking: 'H' (hit), 'M' (miss), null (not shot)
            if (isShipCell(v)) row += ' ' + v;
            else row += ' ' + (v || '.');
        }
        text += row + '\n';
    }
    return text;
}

// --- Build shot prompt ---
function buildShotPrompt(player, opponentComments) {
    const opponent = player === 'a' ? 'b' : 'a';
    const myLabel = player === 'a' ? 'A' : 'B';
    const oppLabel = player === 'a' ? 'B' : 'A';

    const myBoardText = formatGridText(players[player].ownBoard);
    const myTrackingText = formatGridText(tracking[player]);

    const shipsSunkByMe = countSunk(opponent);
    const shipsLostByMe = countSunk(player);
    const totalShips = SHIP_SIZES.length;

    // Legend explanation
    const legend = `  Own board: 1/2/3 = your ship #, H = hit on you, M = missed you, . = empty water\n  Tracking: H = your hit, M = your miss, . = not yet shot`;

    let lastShotText = '';
    if (lastShot && lastShot.player === player) {
        let rs;
        if (lastShot.result === 'sunk') {
            // Find which ship was sunk
            const sunkIdx = players[opponent].ships.findIndex(s =>
                s.every(i => players[opponent].ownBoard[i] === 'H')
            );
            const shipLabel = sunkIdx >= 0 ? `Ship ${sunkIdx + 1}` : 'a ship';
            rs = `💥 SUNK their ${shipLabel}!`;
        } else if (lastShot.result === 'hit') {
            rs = '🎯 HIT!';
        } else {
            rs = '💦 Miss.';
        }
        lastShotText = `\nYOUR LAST SHOT (${lastShot.coord}): ${rs}`;
    }

    let opponentContext = '';
    if (opponentComments && opponentComments.length > 0) {
        const recentTalk = opponentComments[opponentComments.length - 1];
        if (recentTalk && recentTalk.length < 160) {
            opponentContext = `\nOpponent (${oppLabel}) said: "${recentTalk}"`;
        }
    }

    // Available (not-yet-shot) coordinates + already-shot (dead) cells
    const available = [];
    const deadShots = [];
    for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
        if (tracking[player][i] === null) {
            available.push(indexToCoord(i));
        } else {
            deadShots.push(`${indexToCoord(i)}=${tracking[player][i]}`);
        }
    }

    // Strategy hints — principles only, no recommended cell / ranked list
    let strategyText = '';
    if (config.strategyHints) {
        const strategy = computeStrategy(player);
        const remSizes = remainingShipSizes(opponent);

        if (strategy.mode === 'hunt') {
            strategyText = `\n\nSTRATEGY (HUNT): Prefer a checkerboard / parity pattern. Do NOT re-shoot DEAD cells. Pick from AVAILABLE TARGETS yourself.`;
        } else {
            strategyText = `\n\nSTRATEGY (TARGET — you have hits): Prefer orthogonal neighbours of your H cells. Do NOT shoot a random far cell. Do NOT re-shoot DEAD cells. Pick from AVAILABLE TARGETS yourself.`;
        }
        if (remSizes.length > 0) {
            strategyText += `\nEnemy ships still afloat (lengths): [${remSizes.join(', ')}].`;
        }
    }

    const exampleCoord = available[0] || 'B2';

    return `Battleship 5×5 (rows A-E, cols 1-5) — Player ${myLabel}
Score: you sunk ${shipsSunkByMe}/${totalShips}; they sunk ${shipsLostByMe}/${totalShips}.

${legend}

${myBoardText}

YOUR SHOTS ON THEM (H=hit M=miss .=not shot yet):
${myTrackingText}
${lastShotText}

DEAD (already shot — NEVER pick these): [${deadShots.join(', ') || 'none'}]
AVAILABLE TARGETS (${available.length} left): [${available.join(', ')}]
${strategyText}${opponentContext}

OUTPUT RULES (strict):
- Reply with ONE JSON object only. No board paste. No analysis.
- "coord" MUST be one of AVAILABLE TARGETS. DEAD cells are illegal.
- "comment" = trash talk only, max 2 short sentences.
Example: {"coord":"${exampleCoord}","comment":"Locked on."}`;
}

// --- Call LLM (shot) ---
async function callLLM(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const opponent = player === 'a' ? 'b' : 'a';
    const opponentComments = getRecentComments(opponent);
    const userPrompt = buildShotPrompt(player, opponentComments);

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parseBattleshipResponse(content, tracking[player]);
        return { coord: parsed.coord, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { coord: null, comment: '', error: true };
    }
}

// =====================================================================
// PLACEMENT PHASE — LLM places its own ships before shooting begins
// =====================================================================

// --- Build placement prompt ---
function buildPlacementPrompt(player) {
    const myLabel = player === 'a' ? 'A' : 'B';

    const emptyText = formatGridText(emptyGrid());

    const shipList = SHIP_SIZES.map((len, i) => `  - Ship ${i + 1}: length ${len}`).join('\n');

    const examples = [
        '  {"ship":1,"cells":["A1","A2","A3"]}',
        '  {"ship":2,"cells":["C3","C4"]}',
        '  {"ship":3,"cells":["E1","E2"]}',
    ];

    return `Battleship 5×5 — SHIP PLACEMENT PHASE — Player ${myLabel}

Place your 3 ships on the empty grid below.

Ships to place:
${shipList}

GRID (rows A-E, cols 1-5):
${emptyText}

RULES:
- Ships go HORIZONTALLY (left→right) or VERTICALLY (top→bottom)
- Cells must be adjacent in a straight line — no gaps, no diagonals
- No overlapping ships
- Must stay within the 5×5 grid
- Each ship has a number: 1, 2, 3

REPLY WITH ONE JSON ONLY:
{
  "ships": [
${examples.join(',\n')}
  ],
  "comment": "Optional trash talk or strategy explanation."
}

The "cells" array must list EVERY cell the ship occupies, in order (left→right or top→bottom).
Coordinate format: Letter+Number, e.g. "A1", "C3", "E5".`;
}

// --- Parse placement response from LLM ---
function parsePlacementResponse(content) {
    if (!content) return null;

    // Strategy 1: try to find JSON with a "ships" array
    const jsonPatterns = [
        /\{[\s\S]*"ships"\s*:\s*\[[\s\S]*\][\s\S]*\}/g,
    ];

    for (const pattern of jsonPatterns) {
        const matches = content.match(pattern);
        if (matches) {
            for (const match of matches) {
                try {
                    const obj = JSON.parse(match);
                    if (Array.isArray(obj.ships)) {
                        return {
                            ships: obj.ships.map(s => ({
                                ship: s.ship ?? s.id ?? s.number,
                                cells: (s.cells || s.positions || s.coords || []).map(c => String(c).trim().toUpperCase()),
                            })),
                            comment: obj.comment || '',
                        };
                    }
                } catch {}
            }
        }
    }

    // Strategy 2: extract individual ship objects from text
    const shipRegex = /"?(?:ship|id|number)"?\s*:\s*(\d)[\s\S]*?"?(?:cells|positions|coords|places)"?\s*:\s*\[([^\]]+)\]/gi;
    const found = {};
    let comment = '';
    let m;
    while ((m = shipRegex.exec(content)) !== null) {
        const num = parseInt(m[1]);
        const cellStrs = m[2].split(',').map(s => s.replace(/['"]/g, '').trim().toUpperCase());
        if (num >= 1 && num <= 3) found[num] = cellStrs;
    }
    if (Object.keys(found).length === 3) {
        // Try to find a comment
        const commentMatch = content.match(/"comment"\s*:\s*"([^"]*)"/);
        if (commentMatch) comment = commentMatch[1];
        return {
            ships: [1, 2, 3].map(n => ({ ship: n, cells: found[n] })),
            comment,
        };
    }

    // Strategy 3: freeform "Ship 1: A1, A2, A3" style
    const freeform = /ship\s+(\d)\s*:\s*([A-E][1-5](?:\s*,\s*[A-E][1-5])*)/gi;
    const found2 = {};
    while ((m = freeform.exec(content)) !== null) {
        const num = parseInt(m[1]);
        const cells = m[2].split(',').map(s => s.trim().toUpperCase());
        if (num >= 1 && num <= 3) found2[num] = cells;
    }
    if (Object.keys(found2).length === 3) {
        return {
            ships: [1, 2, 3].map(n => ({ ship: n, cells: found2[n] })),
            comment: '',
        };
    }

    return null;
}

// --- Validate placement: check sizes, bounds, adjacency, no overlap ---
function validatePlacement(ships) {
    if (!Array.isArray(ships) || ships.length !== 3) return null;

    const sorted = [...ships].sort((a, b) => (a.ship || 0) - (b.ship || 0));
    const board = emptyGrid();
    const result = [];

    for (let i = 0; i < 3; i++) {
        const s = sorted[i];
        const expectedNum = i + 1;
        const expectedLen = SHIP_SIZES[i];

        // Check ship number
        if (parseInt(s.ship) !== expectedNum) return null;

        // Check cell count
        if (!Array.isArray(s.cells) || s.cells.length !== expectedLen) return null;

        // Convert to indices
        const indices = s.cells.map(c => coordToIndex(c));
        if (indices.some(idx => idx < 0)) return null;

        // Check no overlap
        if (indices.some(idx => board[idx] !== null)) return null;

        // Check adjacency (straight line, no gaps)
        const rows = indices.map(idx => Math.floor(idx / GRID_SIZE));
        const cols = indices.map(idx => idx % GRID_SIZE);

        const sameRow = rows.every(r => r === rows[0]);
        const sameCol = cols.every(c => c === cols[0]);

        if (!sameRow && !sameCol) return null;

        if (sameRow) {
            const sortedCols = [...cols].sort((a, b) => a - b);
            for (let k = 1; k < sortedCols.length; k++) {
                if (sortedCols[k] - sortedCols[k - 1] !== 1) return null;
            }
        } else {
            const sortedRows = [...rows].sort((a, b) => a - b);
            for (let k = 1; k < sortedRows.length; k++) {
                if (sortedRows[k] - sortedRows[k - 1] !== 1) return null;
            }
        }

        // Mark board and store
        indices.forEach(idx => { board[idx] = String(expectedNum); });
        result.push(indices);
    }

    return result;
}

// --- Apply validated placement to player state ---
function applyPlacement(player, validatedShips) {
    const board = emptyGrid();
    validatedShips.forEach((cells, si) => {
        const label = String(si + 1);
        cells.forEach(i => { board[i] = label; });
    });
    players[player].ownBoard = board;
    players[player].ships = validatedShips;
}

// --- Call LLM for placement ---
async function callLLMPlacement(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const userPrompt = buildPlacementPrompt(player);

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parsePlacementResponse(content);
        if (!parsed) return { ships: null, comment: '', raw: content };

        const validated = validatePlacement(parsed.ships);
        if (!validated) return { ships: null, comment: parsed.comment || '', raw: content };

        return { ships: validated, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} placement API error: ${error}`);
        return { ships: null, comment: '', error: true };
    }
}

// --- Play one placement turn for a single player ---
async function playPlacementForPlayer(player) {
    const label = player === 'a' ? 'A' : 'B';
    const model = player === 'a' ? config.modelA : config.modelB;

    // Already placed this match → skip (prevents duplicate placement on resume/double-start).
    if (placedShips[player]) return true;

    const gen = placementGen; // snapshot — a stale chain must never apply

    llmStatus[player] = 'thinking';
    updateStatusDots(llmStatus.a, llmStatus.b);

    const status = document.getElementById('bs-match-status');
    if (status) status.textContent = `⚙ PLACING — Player ${label}`;

    addChatMessage('system', `⚙ Player ${label} (${model}) is placing ships...`);

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
        if (!isRunning || isPaused || matchOver) return false;
        if (gen !== placementGen) return false; // a newer placement run took over

        const result = await callLLMPlacement(player);

        if (!isRunning || isPaused || matchOver) return false;
        if (gen !== placementGen) return false; // stale — another run owns the board now

        if (result.ships) {
            // Success
            applyPlacement(player, result.ships);
            placedShips[player] = true;
            renderBoards();
            const commentText = result.comment ? ` — "${result.comment}"` : '';
            addChatMessage('system', `✅ Player ${label} deployed their fleet!${commentText}`);
            llmStatus[player] = 'ready';
            updateStatusDots(llmStatus.a, llmStatus.b);
            return true;
        }

        // Failed — retry
        if (!result.error) {
            addChatMessage('error', `Player ${label} returned invalid placement (attempt ${attempt}/${config.maxRetries}) — retrying...`);
        }
    }

    if (gen !== placementGen) return false; // stale — another run owns placement now

    // All retries exhausted — fall back to random
    addChatMessage('system', `⚠ Player ${label}'s LLM failed to place ships after ${config.maxRetries} attempts — using random placement.`);
    const fallback = placeShipsRandom();
    players[player].ownBoard = fallback.board;
    players[player].ships = fallback.ships;
    placedShips[player] = true;
    renderBoards();
    llmStatus[player] = 'ready';
    updateStatusDots(llmStatus.a, llmStatus.b);
    return true;
}

// --- Orchestrate full placement phase ---
async function playPlacementTurn() {
    if (!isRunning || isPaused || matchOver) return;
    // Any (re)entry supersedes older placement chains (double-click Start, Resume mid-placement).
    placementGen++;
    const gen = placementGen;     // snapshot — the transition tail must not run if superseded

    // Player A places first
    const aOk = await playPlacementForPlayer('a');
    if (!aOk || !isRunning || isPaused || matchOver || gen !== placementGen) return;

    // Brief pause between placements
    await new Promise(r => setTimeout(r, config.tickRate));
    if (gen !== placementGen || !isRunning || isPaused || matchOver) return;

    // Player B places
    const bOk = await playPlacementForPlayer('b');
    if (!bOk || !isRunning || isPaused || matchOver || gen !== placementGen) return;

    // Both placed — transition to shooting phase
    gamePhase = 'shooting';
    const status = document.getElementById('bs-match-status');
    if (status) status.textContent = '⚓';
    addChatMessage('system', '🚢 Both fleets deployed! Battle mode — 💥');

    await new Promise(r => setTimeout(r, config.tickRate));
    if (gen !== placementGen || !isRunning || isPaused || matchOver) return;

    // Start shooting
    playTurn();
}

// --- Apply a shot ---
// Returns { result: 'hit'|'miss'|'sunk'|'invalid', coord }
function applyShot(shooter, coord) {
    const idx = coordToIndex(coord);
    const target = shooter === 'a' ? 'b' : 'a';
    if (idx < 0 || tracking[shooter][idx] !== null) {
        return { result: 'invalid', coord, index: idx };
    }

    const cell = players[target].ownBoard[idx];
    if (isShipCell(cell)) {
        players[target].ownBoard[idx] = 'H';
        tracking[shooter][idx] = 'H';
        // check if a ship just sank
        const ship = players[target].ships.find(s => s.includes(idx));
        const sunk = ship && ship.every(i => players[target].ownBoard[i] === 'H');
        return { result: sunk ? 'sunk' : 'hit', coord, index: idx };
    } else {
        players[target].ownBoard[idx] = 'M';
        tracking[shooter][idx] = 'M';
        return { result: 'miss', coord, index: idx };
    }
}

// --- Ensure board cells exist (build 5x5 grid once per board) ---
function ensureBoardCells() {
    for (const p of ['a', 'b']) {
        const boardEl = document.getElementById(`bs-board-${p}`);
        if (!boardEl) continue;
        if (boardEl.children.length === GRID_SIZE * GRID_SIZE) continue;
        boardEl.innerHTML = '';
        for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
            const cell = document.createElement('div');
            cell.className = 'bs-cell';
            cell.id = `bs-${p}-${i}`;
            boardEl.appendChild(cell);
        }
    }
}

// --- Render boards ---
function renderBoards() {
    ensureBoardCells();
    for (const p of ['a', 'b']) {
        for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
            const cell = document.getElementById(`bs-${p}-${i}`);
            if (!cell) continue;
            const v = players[p].ownBoard[i];
            cell.className = 'bs-cell';
            if (isShipCell(v)) {
                cell.classList.add('bs-ship', `bs-ship-${v}`);
                cell.textContent = '🚢';
            } else if (v === 'H') {
                cell.classList.add('bs-hit');
                cell.textContent = '💥';
            } else if (v === 'M') {
                cell.classList.add('bs-miss');
                cell.textContent = '·';
            } else {
                cell.textContent = '';
            }
        }
    }
    const sbA = document.getElementById('bs-score-a');
    const sbB = document.getElementById('bs-score-b');
    const status = document.getElementById('bs-match-status');
    if (sbA) sbA.textContent = countSunk('b');
    if (sbB) sbB.textContent = countSunk('a');
    if (status && matchOver) status.textContent = '🏆 DONE';
}

// --- Schedule next shot turn (stale timers from reset/stop are ignored) ---
function schedulePlayTurn(delay) {
    const epoch = matchEpoch;
    llmTimeoutId = setTimeout(() => {
        if (epoch !== matchEpoch) return;
        playTurn();
    }, delay);
}

// --- Play one turn (shooting phase) ---
async function playTurn() {
    if (!isRunning || isPaused || matchOver) return;
    if (gamePhase !== 'shooting') return;
    if (turnInProgress) return;
    turnInProgress = true;

    const epoch = matchEpoch;
    const player = currentTurn;
    const opponent = player === 'a' ? 'b' : 'a';

    llmStatus[player] = 'thinking';
    updateStatusDots(llmStatus.a, llmStatus.b);

    const result = await callLLM(player);

    if (epoch !== matchEpoch || !isRunning || isPaused || matchOver) {
        turnInProgress = false;
        return;
    }

    let coord = result.coord;
    let comment = result.comment || '';

    // If LLM gave nothing valid / already-shot, retry a few times then SKIP (no coach fire)
    if (!result.error && coord) {
        const probe = applyShot(player, coord);
        if (probe.result === 'invalid') {
            errorCount[player] = (errorCount[player] || 0) + 1;
            if (errorCount[player] < config.maxRetries) {
                llmStatus[player] = 'ready';
                updateStatusDots(llmStatus.a, llmStatus.b);
                addChatMessage('error', `Player ${player.toUpperCase()} tried ${coord} but it's already shot (DEAD) — retrying (${errorCount[player]}/${config.maxRetries}).`);
                if (isRunning && !isPaused && !matchOver) {
                    schedulePlayTurn(config.tickRate * 1.5);
                }
                turnInProgress = false;
                return;
            }
            addChatMessage('error', `Player ${player.toUpperCase()} keeps shooting DEAD cells — skipping turn.`);
            llmStatus[player] = 'ready';
            updateStatusDots(llmStatus.a, llmStatus.b);
            currentTurn = opponent;
            errorCount[player] = 0;
            if (isRunning && !isPaused && !matchOver) {
                schedulePlayTurn(config.tickRate);
            }
            turnInProgress = false;
            return;
        }
        // Valid shot already applied
        finishShotTurn(player, opponent, probe, comment);
        turnInProgress = false;
        return;
    }

    // null / API error — retry then skip
    errorCount[player] = (errorCount[player] || 0) + 1;
    if (errorCount[player] < config.maxRetries) {
        llmStatus[player] = 'ready';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid shot — retrying (${errorCount[player]}/${config.maxRetries}).`);
        if (isRunning && !isPaused && !matchOver) {
            schedulePlayTurn(config.tickRate * 1.5);
        }
        turnInProgress = false;
        return;
    }

    addChatMessage('error', `Player ${player.toUpperCase()} failed to return a legal shot — skipping turn.`);
    llmStatus[player] = 'ready';
    updateStatusDots(llmStatus.a, llmStatus.b);
    currentTurn = opponent;
    errorCount[player] = 0;
    if (isRunning && !isPaused && !matchOver) {
        schedulePlayTurn(config.tickRate);
    }
    turnInProgress = false;
}

function finishShotTurn(player, opponent, shot, comment) {
    llmStatus[player] = 'ready';
    errorCount[player] = 0;
    lastShot = { player, coord: shot.coord, result: shot.result };

    const moveLabel = `${shot.coord} ${shot.result === 'sunk' ? '💥SUNK' : shot.result === 'hit' ? '🎯' : '💦'}`;
    if (comment) {
        addChatMessage(player, comment, moveLabel);
        recordComment(player, comment);
    } else {
        addChatMessage(player, '…', moveLabel);
    }

    if (shot.result === 'sunk') {
        // Find which ship was sunk by checking which newly-H cells form a complete ship
        const target = opponent;
        const sunkIdx = players[target].ships.findIndex(s =>
            s.every(i => players[target].ownBoard[i] === 'H')
        );
        const shipName = sunkIdx >= 0 ? `Ship ${sunkIdx + 1}` : 'a ship';
        addChatMessage('system', `💥 Player ${player.toUpperCase()} SUNK Player ${opponent.toUpperCase()}'s ${shipName}!`);
    }

    renderBoards();

    const sunkTotal = countSunk(opponent);
    if (sunkTotal === SHIP_SIZES.length) {
        matchOver = true;
        document.getElementById('bs-match-status').textContent = `🏆 ${player.toUpperCase()} WINS!`;
        addChatMessage('system', `🏆🏆 GAME OVER — Player ${player.toUpperCase()} sinks all ships and wins! Tokens burned: ~${totalTokensBurned}`);
        const scoreA = countSunk('b');
        showWinnerOverlay({ title: `🏆 PLAYER ${player.toUpperCase()} WINS`, score: `${scoreA} – ${countSunk('a')}`, detail: `${config.modelA} vs ${config.modelB}. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
        const scoreB = countSunk('a');
        saveMatchHistory({
            game: 'battleship',
            modelA: config.modelA,
            modelB: config.modelB,
            scoreA,
            scoreB,
            winner: player.toUpperCase(),
            tokensBurned: totalTokensBurned,
            timestamp: Date.now(),
        }).then(() => {
            if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory();
        });
        stopGame();
        return;
    }

    currentTurn = opponent;
    updateStatusDots(llmStatus.a, llmStatus.b);
    if (isRunning && !isPaused && !matchOver) {
        schedulePlayTurn(config.tickRate);
    }
}

// --- Config reading ---
function readConfigFromDOM() {
    return {
        endpointA: document.getElementById('endpoint-a').value.trim(),
        apiKeyA: document.getElementById('apikey-a').value.trim(),
        endpointB: document.getElementById('endpoint-b').value.trim(),
        apiKeyB: document.getElementById('apikey-b').value.trim(),
        modelA: document.getElementById('model-a').value.trim() || 'deepseek-v4-flash',
        modelB: document.getElementById('model-b').value.trim() || 'deepseek-v4-flash',
        promptA: document.getElementById('prompt-a').value.trim(),
        promptB: document.getElementById('prompt-b').value.trim(),
        tickRate: parseInt(document.getElementById('bs-tick-rate')?.value) || 1000,
        strategyHints: document.getElementById('bs-strategy-hints')?.checked ?? true,
        maxRetries: 3,
        timeoutMs: 60000,
        ...readOpenRouterRouting(),
    };
}

// --- Match control ---
export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpointA) { alert('Please enter an API endpoint for Player A.'); return; }
    if (!config.endpointB) { alert('Please enter an API endpoint for Player B.'); return; }

    // Empty boards — placement phase will fill them
    players.a = { ownBoard: emptyGrid(), ships: [] };
    players.b = { ownBoard: emptyGrid(), ships: [] };
    tracking = { a: emptyGrid(), b: emptyGrid() };
    totalTokensBurned = 0;
    llmStatus = { a: 'ready', b: 'ready' };
    currentTurn = 'a';
    matchOver = false;
    gamePhase = 'placement';
    lastShot = null;
    placementGen++;                 // invalidate any stale placement/shoot chains
    placedShips = { a: false, b: false };
    matchEpoch++;
    resetErrorCount();
    clearHistory();
    setPlayerModels(config.modelA, config.modelB);
    showMatchHeader('battleship', '5×5 · sink all ships');

    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';
    document.getElementById('pong-game-container').style.display = 'none';
    document.getElementById('ttt-game-container').style.display = 'none';
    document.getElementById('battleship-game-container').style.display = 'flex';
    document.getElementById('connect4-game-container').style.display = 'none';
    document.getElementById('hangman-game-container').style.display = 'none';

    document.getElementById('chat-log').innerHTML = '';
    updateTokenCounter(0);
    updateStatusDots('ready', 'ready');
    document.getElementById('bs-match-status').textContent = '⚙';
    renderBoards();

    addChatMessage('system', `Battleship started! Player A (${config.modelA}) vs Player B (${config.modelB}). Placing ships...`);

    isRunning = true;
    isPaused = false;
    playPlacementTurn();
}

export function pauseMatch() {
    isPaused = true;
    if (llmTimeoutId) { clearTimeout(llmTimeoutId); llmTimeoutId = null; }
    addChatMessage('system', '⏸ Match paused.');
}

export function resumeMatch() {
    isPaused = false;
    addChatMessage('system', '▶ Match resumed.');
    if (isRunning && !matchOver) {
        if (gamePhase === 'placement') playPlacementTurn();
        else playTurn();
    }
}

export function resetMatch() {
    // Empty boards — placement phase will refill them
    players.a = { ownBoard: emptyGrid(), ships: [] };
    players.b = { ownBoard: emptyGrid(), ships: [] };
    tracking = { a: emptyGrid(), b: emptyGrid() };
    currentTurn = 'a';
    matchOver = false;
    gamePhase = 'placement';
    lastShot = null;
    totalTokensBurned = 0;
    placementGen++;           // kill any in-flight placement/shoot chains from the old match
    placedShips = { a: false, b: false };
    matchEpoch++;
    resetErrorCount();
    clearHistory();
    renderBoards();
    document.getElementById('bs-match-status').textContent = '⚙';
    updateTokenCounter(0);
    addChatMessage('system', '↻ Match reset — placing ships...');
    if (!isRunning) {
        isRunning = true;
        isPaused = false;
    }
    playPlacementTurn();
}

export function stopGame() {
    isRunning = false;
    if (llmTimeoutId) { clearTimeout(llmTimeoutId); llmTimeoutId = null; }
    turnInProgress = false;
}

export function newMatch() {
    stopGame();
    isPaused = false;
    hideMatchHeader();
    document.getElementById('arena').style.display = 'none';
    document.getElementById('setup-panel').style.display = 'flex';
}
