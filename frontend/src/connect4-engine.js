// ======================================================================
// connect4-engine.js — Connect Four with LLM players (turn-based)
// ======================================================================
//
// 6 rows × 7 columns. Players drop discs into a column; gravity fills
// the lowest empty cell. First to connect 4 wins. Best-of series like TTT.
//
//   JSON: {"column": 0-6, "comment": "trash talk"}

import { llmChat, parseConnect4Response, saveMatchHistory, readOpenRouterRouting, openRouterOptsFromConfig } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels, showMatchHeader, hideMatchHeader, updateMatchHeaderRules, showWinnerOverlay, hideWinnerOverlay } from './chat.js';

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
    aggressive: `You play Connect Four. Be FURIOUS and competitive. NEVER paste the board. "analysis" = brief tactical reason for your column. "comment" = short trash talk only (max 2 sentences). Reply with ONLY JSON: {"analysis":"...","column":0-6,"comment":"trash talk"}`,

    philosophical: `You play Connect Four. Be philosophical and brief. NEVER paste the board. "analysis" = brief tactical reason. "comment" = short musing only. Reply with ONLY JSON: {"analysis":"...","column":0-6,"comment":"trash talk"}`,

    corporate: `You play Connect Four. Speak like a tech CEO. NEVER paste the board. "analysis" = brief tactical reason. "comment" = short buzzword trash talk only. Reply with ONLY JSON: {"analysis":"...","column":0-6,"comment":"trash talk"}`,

    chill: `You play Connect Four. Stay zen. NEVER paste the board. "analysis" = brief tactical reason. "comment" = short chill line only. Reply with ONLY JSON: {"analysis":"...","column":0-6,"comment":"trash talk"}`,

    paranoid: `You play Connect Four. Be paranoid. NEVER paste the board. "analysis" = brief tactical reason. "comment" = short paranoid jab only. Reply with ONLY JSON: {"analysis":"...","column":0-6,"comment":"trash talk"}`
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
        timeoutMs: 60000,
        ...readOpenRouterRouting(),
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
                if (line.length === CONNECT) return { cells: line, dir: [dr, dc] };
            }
        }
    }
    return null;
}

function dirLabel(dir) {
    if (!dir) return '';
    const [dr, dc] = dir;
    if (dr === 0 && dc === 1) return 'horizontal →';
    if (dr === 1 && dc === 0) return 'vertical ↑';
    if (dr === 1 && dc === 1) return 'diagonal ↘';
    if (dr === 1 && dc === -1) return 'diagonal ↙';
    return '';
}

/** If dropping in col wins for symbol, return direction label; else ''. */
function winDirForDrop(col, symbol) {
    const row = dropRow(col);
    if (row === -1) return '';
    board[idx(row, col)] = symbol;
    const win = findWinLine(symbol);
    board[idx(row, col)] = null;
    return win ? dirLabel(win.dir) : '';
}

function checkWinner() {
    for (const sym of ['R', 'Y']) {
        const win = findWinLine(sym);
        if (win) return { winner: sym, line: win.cells };
    }
    if (board.every(c => c !== null)) return { winner: 'draw', line: null };
    return null;
}

function formatBoardText() {
    // Show BOTTOM row first — matches how humans see Connect Four (gravity).
    const lines = ['cols: 0 1 2 3 4 5 6', 'BOTTOM'];
    for (let r = ROWS - 1; r >= 0; r--) {
        let row = '';
        for (let c = 0; c < COLS; c++) {
            row += ' ' + (board[idx(r, c)] || '.');
        }
        lines.push(row + `   ← row ${r}`);
    }
    lines.push('TOP');

    // Height / landing info — easier for models than raw grid alone
    const heights = [];
    const landings = [];
    for (let c = 0; c < COLS; c++) {
        const row = dropRow(c);
        if (row === -1) {
            heights.push('FULL');
            landings.push('-');
        } else {
            heights.push(String(ROWS - 1 - row)); // discs already in column
            landings.push(String(row));
        }
    }
    lines.push(`discs_in_col: [${heights.join(', ')}]`);
    lines.push(`your_disc_lands_on_row: [${landings.join(', ')}]  (- = full)`);
    return lines.join('\n');
}

/** Columns where dropping `symbol` immediately wins. */
function winningColumns(symbol) {
    return legalColumns().filter(c => wouldWin(c, symbol));
}

/** Does this drop hand the opponent an instant win on their reply? */
function givesOpponentWin(col, mySymbol, oppSymbol) {
    const row = dropRow(col);
    if (row === -1) return false;
    board[idx(row, col)] = mySymbol;
    const bad = winningColumns(oppSymbol).length > 0;
    board[idx(row, col)] = null;
    return bad;
}

/** Column already has both R and Y — a vertical 4 is impossible there. */
function columnHasBothColors(col) {
    let hasR = false;
    let hasY = false;
    for (let r = 0; r < ROWS; r++) {
        const v = board[idx(r, col)];
        if (v === 'R') hasR = true;
        if (v === 'Y') hasY = true;
    }
    return hasR && hasY;
}

/** Stacking in a mixed column only helps horizontal/diagonal — not vertical. */
function isWastedVerticalStack(col, symbol) {
    if (!columnHasBothColors(col)) return false;
    return !wouldWin(col, symbol);
}

/** Longest same-symbol run through (row,col) in any direction. */
function maxLineThrough(row, col, symbol) {
    const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
    let best = 0;
    for (const [dr, dc] of dirs) {
        let count = 1;
        for (const sign of [-1, 1]) {
            for (let k = 1; k < CONNECT; k++) {
                const rr = row + dr * k * sign;
                const cc = col + dc * k * sign;
                if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS) break;
                if (board[idx(rr, cc)] !== symbol) break;
                count++;
            }
        }
        best = Math.max(best, count);
    }
    return best;
}

/** After dropping in col, which columns would let `symbol` win on a later turn? */
function threatsCreatedBy(col, symbol) {
    const row = dropRow(col);
    if (row === -1) return [];
    board[idx(row, col)] = symbol;
    const threats = legalColumns().filter(c => wouldWin(c, symbol));
    board[idx(row, col)] = null;
    return threats;
}

/** Alternate column when LLM picks a dead vertical stack (never spoils win/block). */
function pickCoachColumn(mySymbol, oppSymbol) {
    const legal = legalColumns();
    if (!legal.length) return null;

    const candidates = legal.filter(c =>
        !givesOpponentWin(c, mySymbol, oppSymbol) && !isWastedVerticalStack(c, mySymbol)
    );
    const pool = candidates.length ? candidates : legal.filter(c => !givesOpponentWin(c, mySymbol, oppSymbol));
    if (!pool.length) return legal[0];

    const ranked = pool.map(c => {
        const row = dropRow(c);
        board[idx(row, c)] = mySymbol;
        const lineScore = maxLineThrough(row, c, mySymbol);
        const forkScore = threatsCreatedBy(c, mySymbol).length;
        board[idx(row, c)] = null;
        return { col: c, score: lineScore * 10 + forkScore * 5 };
    }).sort((a, b) => b.score - a.score);

    return ranked[0]?.col ?? pool[0];
}

/** Summarize best lines per legal column for the prompt (never leaks forced win/block columns). */
function formatLineScan(mySymbol, oppSymbol) {
    const winCols = new Set(winningColumns(mySymbol));
    const blockCols = new Set(winningColumns(oppSymbol));
    if (winCols.size || blockCols.size) {
        return '  (forced win or block — find the column yourself from the board; no spoiler here)';
    }

    const lines = [];
    for (const c of legalColumns()) {
        const row = dropRow(c);
        board[idx(row, c)] = mySymbol;
        for (const [dr, dc, label] of [[0, 1, '→'], [1, 0, '↑'], [1, 1, '↘'], [1, -1, '↙']]) {
            let count = 1;
            for (const sign of [-1, 1]) {
                for (let k = 1; k < CONNECT; k++) {
                    const rr = row + dr * k * sign;
                    const cc = c + dc * k * sign;
                    if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS) break;
                    if (board[idx(rr, cc)] !== mySymbol) break;
                    count++;
                }
            }
            if (count >= 2) {
                lines.push(`  col ${c} → ${count}-in-a-row ${label} (row ${row})`);
            }
        }
        board[idx(row, c)] = null;
    }

    const dead = legalColumns().filter(c => columnHasBothColors(c));
    if (dead.length) {
        lines.push(`  DEAD columns (R+Y mixed — vertical 4 impossible): [${dead.join(', ')}]`);
    }

    return lines.length ? lines.join('\n') : '  (open board — build 2–3 in a row, any direction)';
}

function buildStrategyHints(mySymbol, oppSymbol, oppLabel) {
    if (!config.strategyHints) return '';

    const legal = legalColumns();
    const winCols = winningColumns(mySymbol);
    const blockCols = winningColumns(oppSymbol);
    const deadCols = legal.filter(c => columnHasBothColors(c));
    const wastedIfPlay = deadCols.filter(c => !wouldWin(c, mySymbol));

    let hints = '\n\n=== RULES REMINDER ===';
    hints += `\nWin by connecting FOUR of your discs in ANY of these directions:`;
    hints += `\n  • horizontal (same row)  →→→→`;
    hints += `\n  • vertical (same column)  ↑↑↑↑  (ONLY if column has ONE color)`;
    hints += `\n  • diagonal ↘ / ↙ — most wins happen here; scan every move`;
    hints += `\nIf a column has BOTH R and Y discs, vertical 4 is DEAD — play there only for horizontal/diagonal wins.`;

    hints += '\n\n=== COACH (alerts only — YOU pick the column) ===';
    if (winCols.length) {
        const n = winCols.length;
        hints += `\n1. 🎯 YOU CAN WIN THIS TURN — ${n === 1 ? 'exactly one' : n} winning drop${n === 1 ? '' : 's'} exist. Scan horizontal, vertical, and BOTH diagonals on the board above. Find it yourself — the coach will not name the column.`;
    } else {
        hints += `\n1. No immediate win available (still check diagonals).`;
    }
    if (blockCols.length) {
        hints += `\n2. ⚠️ OPPONENT CAN WIN next turn — you MUST block. Find the blocking column yourself (often diagonal). Coach will not tell you which one.`;
    } else {
        hints += `\n2. No immediate block required — still watch for diagonal 3-in-a-rows.`;
    }

    const suicidal = legal.filter(c => givesOpponentWin(c, mySymbol, oppSymbol));
    if (suicidal.length) {
        hints += `\n3. 🚫 NEVER play columns [${suicidal.join(', ')}] — gifts ${oppLabel} a win.`;
    }

    if (wastedIfPlay.length) {
        hints += `\n4. ☠️ WASTED vertical stacks (mixed column, no H/diag win): [${wastedIfPlay.join(', ')}] — pick a different column.`;
    }

    hints += `\n\n=== LINE SCAN (setup only — no forced-move spoilers) ===`;
    hints += `\n${formatLineScan(mySymbol, oppSymbol)}`;

    if (!winCols.length && !blockCols.length) {
        hints += `\n\n💡 Build 2–3 in a row on a diagonal or horizontal. Do NOT keep dropping in the same mixed column.`;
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
        if (recentTalk && recentTalk.length < 160) {
            opponentContext = `\nOpponent (${oppLabel}) said: "${recentTalk}" — you may jab back in comment.`;
        }
    }

    const myScore = player === 'a' ? seriesScores.a : seriesScores.b;
    const oppScore = player === 'a' ? seriesScores.b : seriesScores.a;
    const goFirst = player === firstPlayer;
    const hints = buildStrategyHints(mySymbol, oppSymbol, oppLabel);

    return `Connect Four — Game ${gameNumber} | Series ${myLabel} ${myScore}-${oppScore} ${oppLabel} (draws ${seriesScores.draws})
You = Player ${myLabel} = ${mySymbol}. Opponent = ${oppSymbol}. You ${goFirst ? 'go first' : 'go second'} this game.
Choose ONE legal column 0-6. Gravity drops your disc to the lowest empty cell in that column.

HOW TO WIN: get 4-in-a-row horizontally, vertically, OR diagonally (↘ and ↙). All four directions are equal — diagonal wins are common and often missed.

BOARD (BOTTOM is where discs stack):
${formatBoardText()}

LEGAL COLUMNS: [${legal.join(', ')}]
${hints}${opponentContext}

OUTPUT RULES (strict):
- THINK FIRST: study the board, weigh the principles above, pick the move YOU think is best. No column is pre-picked for you.
- Reply with ONE JSON object only. No markdown. No board paste.
- "analysis" = 1-2 short lines explaining your move choice (threats you see, what you're setting up). This is required.
- "comment" = trash talk only, max 2 short sentences. Never describe the board.
Example: {"analysis":"Opponent has two open diagonal 3s; dropping here blocks both and sets up my vertical.", "column":4, "comment":"Nice try, I see everything."}`;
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
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parseConnect4Response(content, legalColumns());
        return {
            column: parsed.column,
            comment: parsed.comment || '',
            analysis: parsed.analysis || '',
            raw: content,
        };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { column: null, comment: '', analysis: '', error: true };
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
    if (status && !matchOver) {
        status.textContent = `G${gameNumber}/${config.bestOf}`;
        updateMatchHeaderRules(`best of ${config.bestOf} · game ${gameNumber}`);
    }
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

/** True if someone reached majority wins, or bestOf games have been played (wins + draws). */
function seriesIsComplete() {
    const needed = Math.ceil(config.bestOf / 2);
    const gamesPlayed = seriesScores.a + seriesScores.b + seriesScores.draws;
    return seriesScores.a >= needed || seriesScores.b >= needed || gamesPlayed >= config.bestOf;
}

function seriesWinnerLabel() {
    if (seriesScores.a > seriesScores.b) return 'A';
    if (seriesScores.b > seriesScores.a) return 'B';
    return 'TIE';
}

function endSeries(seriesWinner) {
    matchOver = true;
    if (seriesWinner === 'TIE') {
        document.getElementById('c4-match-status').textContent = `🤝 TIED!`;
        addChatMessage('system', `🤝 SERIES TIED — ${seriesScores.a}-${seriesScores.b} with ${seriesScores.draws} draws. Tokens burned: ~${totalTokensBurned}`);
        showWinnerOverlay({ title: `🤝 SERIES TIED`, score: `${seriesScores.a} – ${seriesScores.b}`, detail: `${config.modelA} vs ${config.modelB}. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
    } else {
        document.getElementById('c4-match-status').textContent = `🏆 ${seriesWinner} WINS!`;
        addChatMessage('system', `🏆🏆 SERIES OVER — Player ${seriesWinner} wins ${seriesScores.a}-${seriesScores.b} (draws: ${seriesScores.draws})! Tokens burned: ~${totalTokensBurned}`);
        showWinnerOverlay({ title: `🏆 PLAYER ${seriesWinner} WINS THE SERIES`, score: `${seriesScores.a} – ${seriesScores.b}`, detail: `${config.modelA} vs ${config.modelB}. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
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
        let column = result.column;

        // Coach: only nudge away from dead vertical stacks — never play win/block for the LLM
        if (config.strategyHints) {
            const oppSymbol = symbolFor(opponent);
            if (isWastedVerticalStack(column, symbol)) {
                const alt = pickCoachColumn(symbol, oppSymbol);
                if (alt !== null && alt !== column) {
                    addChatMessage('system', `⚡ Coach: col ${column} is a dead vertical stack — redirected to col ${alt}.`);
                    column = alt;
                }
            }
        }

        const placed = applyDrop(column, symbol);
        if (!placed) {
            // Shouldn't happen if legal — treat as invalid
            addChatMessage('error', `Player ${player.toUpperCase()} drop failed on column ${column}.`);
            turnInProgress = false;
            if (isRunning && !isPaused && !matchOver) {
                llmTimeoutId = setTimeout(playTurn, config.tickRate);
            }
            return;
        }
        llmStatus[player] = 'ready';
        errorCount[player] = 0;

        if (result.comment) {
            addChatMessage(player, result.comment, `col ${column}`, result.analysis);
            recordComment(player, result.comment);
        } else {
            // Still show the move even without trash talk
            addChatMessage(player, '…', `col ${column}`, result.analysis);
        }

        const outcome = checkWinner();
        if (outcome && outcome.winner === symbol) {
            lastWinLine = outcome.line;
            renderBoard();
            seriesScores[player]++;
            addChatMessage('system', `🏆 Player ${player.toUpperCase()} wins Game ${gameNumber}! Series: A ${seriesScores.a} - ${seriesScores.b} B`);

            if (seriesIsComplete()) {
                endSeries(seriesWinnerLabel());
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

            if (seriesIsComplete()) {
                endSeries(seriesWinnerLabel());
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
    document.getElementById('hangman-game-container').style.display = 'none';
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
    showMatchHeader('connect4', `best of ${config.bestOf} · game 1`);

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
    hideMatchHeader();
    document.getElementById('arena').style.display = 'none';
    document.getElementById('setup-panel').style.display = 'flex';
}
