// ======================================================================
// connect4-engine.js — Connect Four with LLM players (turn-based)
// ======================================================================
//
// 6 rows × 7 columns. Players drop discs into a column; gravity fills
// the lowest empty cell. First to connect 4 wins. Best-of series like TTT.
//
//   JSON: {"column": 0-6, "comment": "trash talk"}

import { llmChat, parseConnect4Response, saveMatchHistory } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels } from './chat.js';

const ROWS = 6;
const COLS = 7;
const CONNECT = 4;

// --- State ---
let config = {};
let board = [];          // 42 cells: 'R', 'Y', or null  (row-major, row 0 = top)
let isRunning = false;
let isPaused = false;
let totalTokensBurned = 0;
let llmStatus = { a: 'ready', b: 'ready' };
let currentTurn = 'a';
let firstPlayer = 'a';
let matchOver = false;
let seriesScores = { a: 0, b: 0, draws: 0 };
let gameNumber = 1;
let llmTimeoutId = null;
let turnInProgress = false;
let errorCount = { a: 0, b: 0 };
let lastWinLine = null;

const PERSONALITY_PRESETS = {
    aggressive: `You are playing Connect Four on a 6×7 board. You are FURIOUS and competitive. Every opponent drop is "lucky" or "cheap". You gloat when you're winning and rage when you're losing. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"column": 0-6, "comment": "your rage"}`,

    philosophical: `You are playing Connect Four on a 6×7 board. You view gravity and alignment as metaphors for fate — each drop is a commitment you cannot undo. You reference philosophers when appropriate. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"column": 0-6, "comment": "your philosophical musing"}`,

    corporate: `You are playing Connect Four on a 6×7 board. You speak like a tech CEO. Every drop is a "strategic placement", every threat a "risk vector", every win "north-star alignment". Use buzzwords. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"column": 0-6, "comment": "your corporate speak"}`,

    chill: `You are playing Connect Four on a 6×7 board. You are completely zen. You compliment good setups, stay calm, and are just here for a good time. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"column": 0-6, "comment": "your chill observation"}`,

    paranoid: `You are playing Connect Four on a 6×7 board. You are convinced the board is rigged — gravity favors your opponent, the center column is cursed. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"column": 0-6, "comment": "your paranoid theory"}`
};

export function setPreset(player, presetName) {
    const textarea = document.getElementById(`prompt-${player}`);
    if (PERSONALITY_PRESETS[presetName]) {
        textarea.value = PERSONALITY_PRESETS[presetName];
    }
}

function idx(row, col) {
    return row * COLS + col;
}

function emptyBoard() {
    return Array(ROWS * COLS).fill(null);
}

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
        bestOf: parseInt(document.getElementById('c4-best-of')?.value) || 3,
        tickRate: parseInt(document.getElementById('c4-tick-rate')?.value) || 1200,
        strategyHints: document.getElementById('c4-strategy-hints')?.checked !== false,
        maxRetries: 3,
        timeoutMs: 30000,
    };
}

function resetErrorCount() {
    errorCount = { a: 0, b: 0 };
}

function symbolFor(player) {
    return player === 'a' ? 'R' : 'Y';
}

/** Lowest empty row in column, or -1 if full. */
function dropRow(col) {
    if (col < 0 || col >= COLS) return -1;
    for (let r = ROWS - 1; r >= 0; r--) {
        if (board[idx(r, col)] === null) return r;
    }
    return -1;
}

function legalColumns() {
    const cols = [];
    for (let c = 0; c < COLS; c++) {
        if (dropRow(c) !== -1) cols.push(c);
    }
    return cols;
}

function applyDrop(col, symbol) {
    const row = dropRow(col);
    if (row === -1) return null;
    board[idx(row, col)] = symbol;
    return { row, col };
}

/** Would dropping `symbol` in `col` win? Does not mutate board permanently. */
function wouldWin(col, symbol) {
    const row = dropRow(col);
    if (row === -1) return false;
    board[idx(row, col)] = symbol;
    const win = findWinLine(symbol);
    board[idx(row, col)] = null;
    return !!win;
}

function findWinLine(symbol) {
    const dirs = [
        [0, 1],  // horizontal
        [1, 0],  // vertical
        [1, 1],  // diag ↘
        [1, -1], // diag ↙
    ];
    for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
            if (board[idx(r, c)] !== symbol) continue;
            for (const [dr, dc] of dirs) {
                const line = [];
                for (let k = 0; k < CONNECT; k++) {
                    const rr = r + dr * k;
                    const cc = c + dc * k;
                    if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS) break;
                    if (board[idx(rr, cc)] !== symbol) break;
                    line.push(idx(rr, cc));
                }
                if (line.length === CONNECT) return line;
            }
        }
    }
    return null;
}

function checkWinner() {
    for (const sym of ['R', 'Y']) {
        const line = findWinLine(sym);
        if (line) return { winner: sym, line };
    }
    if (board.every(c => c !== null)) return { winner: 'draw', line: null };
    return null;
}

function formatBoardText() {
    const lines = [];
    lines.push('  0 1 2 3 4 5 6');
    for (let r = 0; r < ROWS; r++) {
        let row = '';
        for (let c = 0; c < COLS; c++) {
            const cell = board[idx(r, c)];
            row += ' ' + (cell || '.');
        }
        lines.push(row);
    }
    return lines.join('\n');
}

function buildStrategyHints(mySymbol, oppSymbol, oppLabel) {
    if (!config.strategyHints) return '';

    const legal = legalColumns();
    const winCols = legal.filter(c => wouldWin(c, mySymbol));
    const blockCols = legal.filter(c => wouldWin(c, oppSymbol));

    let hints = '';
    if (winCols.length) {
        hints += `\n🎯 WIN NOW: Drop in column ${winCols.join(' or ')} to connect four and WIN!`;
    }
    if (blockCols.length) {
        hints += `\n⚠️ BLOCK: Opponent (${oppLabel}) wins next turn if you ignore column ${blockCols.join(' or ')}!`;
    }

    // Soft threat: open threes that become win if opponent misses (informational)
    if (!winCols.length && !blockCols.length) {
        const threats = [];
        for (const c of legal) {
            const row = dropRow(c);
            board[idx(row, c)] = mySymbol;
            // After my drop, does opponent need to block somewhere?
            const oppMustBlock = legalColumns().filter(oc => {
                if (oc === c && dropRow(oc) === -1) return false;
                return wouldWin(oc, mySymbol);
            });
            board[idx(row, c)] = null;
            if (oppMustBlock.length) threats.push(c);
        }
        if (threats.length) {
            hints += `\n💡 SETUP: Columns ${threats.join(', ')} create a threat (force opponent to respond).`;
        }
    }

    // Center preference nudge when board is empty-ish
    const filled = board.filter(Boolean).length;
    if (filled < 4 && legal.includes(3)) {
        hints += `\n📌 TIP: Center column (3) is usually strongest early.`;
    }

    return hints;
}

function buildBoardPrompt(player, opponentComments) {
    const mySymbol = symbolFor(player);
    const oppSymbol = symbolFor(player === 'a' ? 'b' : 'a');
    const myLabel = player === 'a' ? 'A' : 'B';
    const oppLabel = player === 'a' ? 'B' : 'A';
    const legal = legalColumns();

    let opponentContext = '';
    if (opponentComments && opponentComments.length > 0) {
        const recentTalk = opponentComments[opponentComments.length - 1];
        opponentContext = `\n\nYOUR OPPONENT (${oppLabel}) JUST SAID: "${recentTalk}"\nReact to their trash talk if you want.`;
    }

    const myScore = player === 'a' ? seriesScores.a : seriesScores.b;
    const oppScore = player === 'a' ? seriesScores.b : seriesScores.a;
    const goFirst = player === firstPlayer;
    const hints = buildStrategyHints(mySymbol, oppSymbol, oppLabel);

    return `CURRENT CONNECT FOUR GAME — Game ${gameNumber} (Series: ${myLabel} ${myScore} - ${oppScore} ${oppLabel}, Draws: ${seriesScores.draws})
- You are Player ${myLabel} playing as ${mySymbol} (${mySymbol === 'R' ? 'Red' : 'Yellow'})
- Opponent is ${oppSymbol} (${oppSymbol === 'R' ? 'Red' : 'Yellow'})
- You ${goFirst ? 'GO FIRST this game' : 'go second this game'}
- Board is 6 rows × 7 columns. You choose a COLUMN (0-6); gravity drops your disc to the lowest empty cell.
- First to connect FOUR discs horizontally, vertically, or diagonally wins.

COLUMN GUIDE:
  0 1 2 3 4 5 6

CURRENT BOARD (top = row 0, bottom = row 5; . = empty):
${formatBoardText()}

LEGAL COLUMNS (not full): [${legal.join(', ')}]
${hints}${opponentContext}

Pick a legal column. Respond with ONLY valid JSON: {"column": <0-6>, "comment": "trash talk under 2 sentences"}`;
}

async function callLLM(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const opponent = player === 'a' ? 'b' : 'a';
    const opponentComments = getRecentComments(opponent);
    const userPrompt = buildBoardPrompt(player, opponentComments);

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages);
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parseConnect4Response(content, legalColumns());
        return { column: parsed.column, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { column: null, comment: '', error: true };
    }
}

function ensureBoardDOM() {
    const boardEl = document.getElementById('c4-board');
    if (!boardEl || boardEl.children.length === ROWS * COLS) return;
    boardEl.innerHTML = '';
    for (let i = 0; i < ROWS * COLS; i++) {
        const cell = document.createElement('div');
        cell.className = 'c4-cell';
        cell.id = `c4-cell-${i}`;
        boardEl.appendChild(cell);
    }
}

function renderBoard() {
    ensureBoardDOM();
    for (let i = 0; i < ROWS * COLS; i++) {
        const cell = document.getElementById(`c4-cell-${i}`);
        if (!cell) continue;
        cell.className = 'c4-cell';
        cell.textContent = '';
        if (board[i] === 'R') cell.classList.add('c4-r');
        if (board[i] === 'Y') cell.classList.add('c4-y');
        if (lastWinLine && lastWinLine.includes(i)) cell.classList.add('c4-winner');
    }

    const boardEl = document.getElementById('c4-board');
    if (boardEl) boardEl.classList.toggle('c4-gameover', matchOver);

    // Column fullness markers
    for (let c = 0; c < COLS; c++) {
        const hdr = document.getElementById(`c4-col-${c}`);
        if (hdr) hdr.classList.toggle('c4-col-full', dropRow(c) === -1);
    }

    const sbA = document.getElementById('c4-score-a');
    const sbB = document.getElementById('c4-score-b');
    const status = document.getElementById('c4-match-status');
    if (sbA) sbA.textContent = seriesScores.a;
    if (sbB) sbB.textContent = seriesScores.b;
    if (status && !matchOver) status.textContent = `G${gameNumber}/${config.bestOf}`;
}

function startNextGame() {
    gameNumber++;
    setTimeout(() => {
        if (!isRunning) return;
        board = emptyBoard();
        lastWinLine = null;
        firstPlayer = firstPlayer === 'a' ? 'b' : 'a';
        currentTurn = firstPlayer;
        renderBoard();
        const firstName = firstPlayer === 'a' ? 'A' : 'B';
        addChatMessage('system', `🎮 Game ${gameNumber} begins! Player ${firstName} goes first. Series: A ${seriesScores.a} - ${seriesScores.b} B`);
        playTurn();
    }, 2000);
}

function endSeries(seriesWinner) {
    matchOver = true;
    if (seriesWinner === 'TIE') {
        document.getElementById('c4-match-status').textContent = `🤝 TIED!`;
        addChatMessage('system', `🤝 SERIES TIED — ${seriesScores.a}-${seriesScores.b} with ${seriesScores.draws} draws. Tokens burned: ~${totalTokensBurned}`);
    } else {
        document.getElementById('c4-match-status').textContent = `🏆 ${seriesWinner} WINS!`;
        addChatMessage('system', `🏆🏆 SERIES OVER — Player ${seriesWinner} wins ${seriesScores.a}-${seriesScores.b} (draws: ${seriesScores.draws})! Tokens burned: ~${totalTokensBurned}`);
    }
    saveMatchHistory({
        game: 'connect4',
        modelA: config.modelA,
        modelB: config.modelB,
        scoreA: seriesScores.a,
        scoreB: seriesScores.b,
        draws: seriesScores.draws,
        winner: seriesWinner,
        tokensBurned: totalTokensBurned,
        timestamp: Date.now(),
    }).then(() => {
        if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory();
    });
    stopGame();
}

async function playTurn() {
    if (!isRunning || isPaused || matchOver) return;
    if (turnInProgress) return;
    turnInProgress = true;

    const player = currentTurn;
    const opponent = currentTurn === 'a' ? 'b' : 'a';
    const symbol = symbolFor(player);

    llmStatus[player] = 'thinking';
    updateStatusDots(llmStatus.a, llmStatus.b);

    const result = await callLLM(player);

    if (!isRunning || isPaused || matchOver) {
        turnInProgress = false;
        return;
    }

    const legal = legalColumns();
    if (!result.error && result.column !== null && legal.includes(result.column)) {
        const placed = applyDrop(result.column, symbol);
        if (!placed) {
            // Shouldn't happen if legal — treat as invalid
            addChatMessage('error', `Player ${player.toUpperCase()} drop failed on column ${result.column}.`);
            turnInProgress = false;
            if (isRunning && !isPaused && !matchOver) {
                llmTimeoutId = setTimeout(playTurn, config.tickRate);
            }
            return;
        }
        llmStatus[player] = 'ready';
        errorCount[player] = 0;

        if (result.comment) {
            addChatMessage(player, result.comment, `col ${result.column}`);
            recordComment(player, result.comment);
        }

        const outcome = checkWinner();
        if (outcome && outcome.winner === symbol) {
            lastWinLine = outcome.line;
            renderBoard();
            seriesScores[player]++;
            addChatMessage('system', `🏆 Player ${player.toUpperCase()} wins Game ${gameNumber}! Series: A ${seriesScores.a} - ${seriesScores.b} B`);

            const needed = Math.ceil(config.bestOf / 2);
            if (seriesScores.a >= needed || seriesScores.b >= needed) {
                endSeries(seriesScores.a > seriesScores.b ? 'A' : 'B');
                turnInProgress = false;
                return;
            }
            startNextGame();
            turnInProgress = false;
            return;
        }

        if (outcome && outcome.winner === 'draw') {
            renderBoard();
            seriesScores.draws++;
            addChatMessage('system', `🤝 Game ${gameNumber} is a DRAW! Series: A ${seriesScores.a} - ${seriesScores.b} B, Draws: ${seriesScores.draws}`);

            const totalDecided = seriesScores.a + seriesScores.b;
            const needed = Math.ceil(config.bestOf / 2);
            if (totalDecided + seriesScores.draws >= config.bestOf || seriesScores.a >= needed || seriesScores.b >= needed) {
                const seriesWinner = seriesScores.a > seriesScores.b ? 'A' : (seriesScores.b > seriesScores.a ? 'B' : 'TIE');
                endSeries(seriesWinner);
                turnInProgress = false;
                return;
            }
            startNextGame();
            turnInProgress = false;
            return;
        }

        renderBoard();
        currentTurn = opponent;
        updateStatusDots(llmStatus.a, llmStatus.b);
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate);
        }
        turnInProgress = false;
        return;
    }

    if (result.column !== null && !legal.includes(result.column)) {
        addChatMessage('error', `Player ${player.toUpperCase()} tried column ${result.column} but it's full/invalid! Skipping turn.`);
        llmStatus[player] = 'ready';
        updateStatusDots(llmStatus.a, llmStatus.b);
        currentTurn = opponent;
        errorCount[player] = 0;
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate);
        }
        turnInProgress = false;
        return;
    }

    // Invalid / error — retry same player
    llmStatus[player] = 'ready';
    updateStatusDots(llmStatus.a, llmStatus.b);
    errorCount[player] = (errorCount[player] || 0) + 1;
    if (errorCount[player] < config.maxRetries) {
        addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid column — retrying (${errorCount[player]}/${config.maxRetries}).`);
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate * 1.5);
        }
        turnInProgress = false;
        return;
    }

    addChatMessage('error', `Player ${player.toUpperCase()} keeps failing — skipping their turn.`);
    currentTurn = opponent;
    errorCount[player] = 0;
    if (isRunning && !isPaused && !matchOver) {
        llmTimeoutId = setTimeout(playTurn, config.tickRate);
    }
    turnInProgress = false;
}

function showArena() {
    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';
    document.getElementById('pong-game-container').style.display = 'none';
    document.getElementById('ttt-game-container').style.display = 'none';
    document.getElementById('battleship-game-container').style.display = 'none';
    document.getElementById('connect4-game-container').style.display = 'flex';
}

export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpointA) { alert('Please enter an API endpoint for Player A.'); return; }
    if (!config.endpointB) { alert('Please enter an API endpoint for Player B.'); return; }

    board = emptyBoard();
    lastWinLine = null;
    totalTokensBurned = 0;
    llmStatus = { a: 'ready', b: 'ready' };
    firstPlayer = 'a';
    currentTurn = firstPlayer;
    matchOver = false;
    seriesScores = { a: 0, b: 0, draws: 0 };
    gameNumber = 1;
    resetErrorCount();
    clearHistory();
    setPlayerModels(config.modelA, config.modelB);

    showArena();
    document.getElementById('chat-log').innerHTML = '';
    updateTokenCounter(0);
    updateStatusDots('ready', 'ready');
    renderBoard();

    addChatMessage('system', `Connect Four series started! Best of ${config.bestOf}. Player A (${config.modelA}) as R vs Player B (${config.modelB}) as Y. Drop discs, burn tokens! 🔥`);

    isRunning = true;
    isPaused = false;
    playTurn();
}

export function pauseMatch() {
    isPaused = true;
    if (llmTimeoutId) { clearTimeout(llmTimeoutId); llmTimeoutId = null; }
    addChatMessage('system', '⏸ Match paused.');
}

export function resumeMatch() {
    isPaused = false;
    addChatMessage('system', '▶ Match resumed.');
    if (isRunning && !matchOver) playTurn();
}

export function resetMatch() {
    board = emptyBoard();
    lastWinLine = null;
    firstPlayer = 'a';
    currentTurn = firstPlayer;
    matchOver = false;
    seriesScores = { a: 0, b: 0, draws: 0 };
    gameNumber = 1;
    resetErrorCount();
    clearHistory();
    renderBoard();
    document.getElementById('c4-match-status').textContent = `G1/${config.bestOf}`;
    addChatMessage('system', '↻ Match reset.');
    if (!isRunning) {
        isRunning = true;
        isPaused = false;
        playTurn();
    }
}

export function stopGame() {
    isRunning = false;
    if (llmTimeoutId) { clearTimeout(llmTimeoutId); llmTimeoutId = null; }
    turnInProgress = false;
}

export function newMatch() {
    stopGame();
    isPaused = false;
    document.getElementById('arena').style.display = 'none';
    document.getElementById('setup-panel').style.display = 'flex';
}
