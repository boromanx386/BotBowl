// ======================================================================
// tictactoe-engine.js — Tic-Tac-Toe with LLM players (turn-based)
// ======================================================================
//
// Unlike Pong (real-time), TTT is strictly turn-based:
//   Turn 1: LLM A (X) sees board → picks move 0-8 → trash talks
//   Turn 2: LLM B (O) sees board + A's comment → picks move → reacts
//   Turn 3: LLM A sees board + B's comment → picks move → reacts
//   ...until someone wins or board is full
//
// Multiple games can be played (best-of series).

import { llmChat, parseTTTResponse, saveMatchHistory, readOpenRouterRouting, openRouterOptsFromConfig } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels, showMatchHeader, hideMatchHeader, updateMatchHeaderRules } from './chat.js';

// --- State ---
let config = {};
let board = [];          // 9 cells: 'X', 'O', or null
let isRunning = false;
let isPaused = false;
let totalTokensBurned = 0;
let llmStatus = { a: 'ready', b: 'ready' };
let currentTurn = 'a';   // whose turn is it now
let firstPlayer = 'a';   // who goes first — alternates each game for fairness (A is always X, B is always O)
let matchOver = false;
let seriesScores = { a: 0, b: 0, draws: 0 };
let gameNumber = 1;
let llmTimeoutId = null;
let turnInProgress = false;
let errorCount = { a: 0, b: 0 };

// --- Personality presets (TTT-specific) ---
const PERSONALITY_PRESETS = {
    aggressive: `You are playing Tic-Tac-Toe. You are FURIOUS and competitive. Every opponent move is "lucky" or "cheap". You gloat when you're winning and rage when you're losing. Keep trash talk under 2 sentences. You MUST respond with ONLY valid JSON: {"move": 0-8, "comment": "your rage"}`,

    philosophical: `You are playing Tic-Tac-Toe. You view it as a metaphor for fate vs free will — the board is destiny, each move a choice. You reference philosophers when appropriate. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"move": 0-8, "comment": "your philosophical musing"}`,

    corporate: `You are playing Tic-Tac-Toe. You speak like a tech CEO. Every move is a "strategic pivot", every win is "synergy", every loss is a "learning opportunity". Use buzzwords. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"move": 0-8, "comment": "your corporate speak"}`,

    chill: `You are playing Tic-Tac-Toe. You are completely zen. You compliment good moves, stay calm, and are just here for a good time. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"move": 0-8, "comment": "your chill observation"}`,

    paranoid: `You are playing Tic-Tac-Toe. You are convinced the game is rigged. Your opponent is cheating, the board is biased, the rules don't apply to you. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"move": 0-8, "comment": "your paranoid theory"}`
};

export function setPreset(player, presetName) {
    const textarea = document.getElementById(`prompt-${player}`);
    if (PERSONALITY_PRESETS[presetName]) {
        textarea.value = PERSONALITY_PRESETS[presetName];
    }
}

// --- Win lines ---
const WIN_LINES = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],   // rows
    [0, 3, 6], [1, 4, 7], [2, 5, 8],   // cols
    [0, 4, 8], [2, 4, 6]               // diagonals
];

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
        bestOf: parseInt(document.getElementById('ttt-best-of')?.value) || 3,
        tickRate: parseInt(document.getElementById('ttt-tick-rate')?.value) || 1000,
        maxRetries: 3,
        timeoutMs: 30000,
        ...readOpenRouterRouting(),
    };
}

// --- Reset error counters (called on match start/reset) ---
function resetErrorCount() {
    errorCount = { a: 0, b: 0 };
}

// --- Check winner ---
function checkWinner() {
    for (const [i, j, k] of WIN_LINES) {
        if (board[i] && board[i] === board[j] && board[i] === board[k]) {
            return board[i]; // 'X' or 'O'
        }
    }
    if (board.every(cell => cell !== null)) return 'draw';
    return null;
}

// --- Build board prompt ---
function buildBoardPrompt(player, opponentComments) {
    const mySymbol = player === 'a' ? 'X' : 'O';
    const oppSymbol = player === 'a' ? 'O' : 'X';
    const myLabel = player === 'a' ? 'A' : 'B';
    const oppLabel = player === 'a' ? 'B' : 'A';

    // Format board visually
    const cells = board.map(c => c || '_');
    const boardText =
        ` ${cells[0]} | ${cells[1]} | ${cells[2]}\n` +
        `---------\n` +
        ` ${cells[3]} | ${cells[4]} | ${cells[5]}\n` +
        `---------\n` +
        ` ${cells[6]} | ${cells[7]} | ${cells[8]}`;

    // Available moves
    const available = board.map((c, i) => c === null ? i : null).filter(i => i !== null);

    // Threat analysis — is opponent about to win?
    let threatWarning = '';
    for (const [i, j, k] of WIN_LINES) {
        const line = [board[i], board[j], board[k]];
        const oppCount = line.filter(c => c === oppSymbol).length;
        const emptyCount = line.filter(c => c === null).length;
        if (oppCount === 2 && emptyCount === 1) {
            const winPos = [i, j, k].find(idx => board[idx] === null);
            threatWarning = `\n⚠️ WARNING: Your opponent (${oppLabel}, ${oppSymbol}) has TWO in a row! Block position ${winPos} or you LOSE!`;
            break;
        }
    }

    // Winning move analysis — can I win now?
    let winHint = '';
    for (const [i, j, k] of WIN_LINES) {
        const line = [board[i], board[j], board[k]];
        const myCount = line.filter(c => c === mySymbol).length;
        const emptyCount = line.filter(c => c === null).length;
        if (myCount === 2 && emptyCount === 1) {
            const winPos = [i, j, k].find(idx => board[idx] === null);
            winHint = `\n🎯 OPPORTUNITY: You have TWO in a row! Play position ${winPos} to WIN!`;
            break;
        }
    }

    // Opponent context
    let opponentContext = '';
    if (opponentComments && opponentComments.length > 0) {
        const recentTalk = opponentComments[opponentComments.length - 1];
        opponentContext = `\n\nYOUR OPPONENT (${oppLabel}) JUST SAID: "${recentTalk}"\nReact to their trash talk if you want.`;
    }

    const myScore = player === 'a' ? seriesScores.a : seriesScores.b;
    const oppScore = player === 'a' ? seriesScores.b : seriesScores.a;
    const goFirst = player === firstPlayer;

    return `CURRENT TIC-TAC-TOE GAME — Game ${gameNumber} (Series: ${myLabel} ${myScore} - ${oppScore} ${oppLabel}, Draws: ${seriesScores.draws})
- You are Player ${myLabel} playing as ${mySymbol}
- You ${goFirst ? 'GO FIRST this game' : 'go second this game'}
- Board positions:
  0 | 1 | 2
  ---------
  3 | 4 | 5
  ---------
  6 | 7 | 8

CURRENT BOARD:
${boardText}

AVAILABLE MOVES: [${available.join(', ')}]
${threatWarning}${winHint}${opponentContext}

Pick your move from the available positions. Respond with ONLY valid JSON: {"move": <number 0-8>, "comment": "trash talk under 2 sentences"}`;
}

// --- Call LLM ---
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
        const content = await llmChat(endpoint, apiKey, model, messages, openRouterOptsFromConfig(config, player));
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parseTTTResponse(content, board);
        return { move: parsed.move, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { move: null, comment: '', error: true };
    }
}

// --- Render board ---
function renderBoard() {
    const boardEl = document.getElementById('ttt-board');
    for (let i = 0; i < 9; i++) {
        const cell = document.getElementById(`ttt-cell-${i}`);
        if (!cell) continue;
        cell.textContent = board[i] || '';
        cell.className = 'ttt-cell';
        if (board[i] === 'X') cell.classList.add('ttt-x');
        if (board[i] === 'O') cell.classList.add('ttt-o');
    }
    if (boardEl) {
        boardEl.classList.toggle('ttt-gameover', matchOver);
    }

    // Update series scoreboard
    const sbA = document.getElementById('ttt-score-a');
    const sbB = document.getElementById('ttt-score-b');
    const status = document.getElementById('ttt-match-status');
    if (sbA) sbA.textContent = seriesScores.a;
    if (sbB) sbB.textContent = seriesScores.b;
    if (status) {
        if (matchOver) {
            status.textContent = `🏆 DONE`;
        } else {
            status.textContent = `G${gameNumber}/${config.bestOf}`;
            updateMatchHeaderRules(`best of ${config.bestOf} · game ${gameNumber}`);
        }
    }
}

// --- Highlight winning line ---
function highlightWinLine(line) {
    for (const idx of line) {
        const cell = document.getElementById(`ttt-cell-${idx}`);
        if (cell) cell.classList.add('ttt-winner');
    }
}

// --- Play one turn ---
async function playTurn() {
    if (!isRunning || isPaused || matchOver) return;
    if (turnInProgress) return;          // prevent concurrent turns
    turnInProgress = true;

    const player = currentTurn;
    const opponent = currentTurn === 'a' ? 'b' : 'a';
    const symbol = player === 'a' ? 'X' : 'O';

    llmStatus[player] = 'thinking';
    updateStatusDots(llmStatus.a, llmStatus.b);

    const result = await callLLM(player);

    // Paused or stopped while waiting for LLM — discard this turn
    if (!isRunning || isPaused || matchOver) {
        turnInProgress = false;
        return;
    }

    if (!result.error && result.move !== null && board[result.move] === null) {
        // Valid move
        board[result.move] = symbol;
        llmStatus[player] = 'ready';

        if (result.comment) {
            addChatMessage(player, result.comment, `pos ${result.move}`);
            recordComment(player, result.comment);
        }

        renderBoard();

        // Check for win/draw
        const winner = checkWinner();
        if (winner === symbol) {
            // This player won the game
            const winLine = WIN_LINES.find(([i, j, k]) =>
                board[i] === symbol && board[j] === symbol && board[k] === symbol);
            if (winLine) highlightWinLine(winLine);

            seriesScores[player]++;
            addChatMessage('system', `🏆 Player ${player.toUpperCase()} wins Game ${gameNumber}! Series: A ${seriesScores.a} - ${seriesScores.b} B`);

            // Check if series is over
            const needed = Math.ceil(config.bestOf / 2);
            if (seriesScores.a >= needed || seriesScores.b >= needed) {
                const seriesWinner = seriesScores.a > seriesScores.b ? 'A' : 'B';
                matchOver = true;
                document.getElementById('ttt-match-status').textContent = `🏆 ${seriesWinner} WINS!`;
                addChatMessage('system', `🏆🏆 SERIES OVER — Player ${seriesWinner} wins ${seriesScores.a}-${seriesScores.b} (draws: ${seriesScores.draws})! Tokens burned: ~${totalTokensBurned}`);
                saveMatchHistory({ game: 'tictactoe', modelA: config.modelA, modelB: config.modelB, scoreA: seriesScores.a, scoreB: seriesScores.b, draws: seriesScores.draws, winner: seriesWinner, tokensBurned: totalTokensBurned, timestamp: Date.now() }).then(() => { if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory(); });
                stopGame();
                turnInProgress = false;
                return;
            }

            // Start next game after a pause
            gameNumber++;
            setTimeout(() => {
                if (!isRunning) return;
                board = Array(9).fill(null);
                firstPlayer = firstPlayer === 'a' ? 'b' : 'a'; // alternate who goes first
                currentTurn = firstPlayer;
                renderBoard();
                const firstName = firstPlayer === 'a' ? 'A' : 'B';
                addChatMessage('system', `🎮 Game ${gameNumber} begins! Player ${firstName} goes first. Series: A ${seriesScores.a} - ${seriesScores.b} B`);
                playTurn();
            }, 2000);
            turnInProgress = false;
            return;
        } else if (winner === 'draw') {
            seriesScores.draws++;
            addChatMessage('system', `🤝 Game ${gameNumber} is a DRAW! Series: A ${seriesScores.a} - ${seriesScores.b} B, Draws: ${seriesScores.draws}`);

            // Check if more games needed
            const totalDecided = seriesScores.a + seriesScores.b;
            const needed = Math.ceil(config.bestOf / 2);
            if (totalDecided + seriesScores.draws >= config.bestOf || seriesScores.a >= needed || seriesScores.b >= needed) {
                matchOver = true;
                const seriesWinner = seriesScores.a > seriesScores.b ? 'A' : (seriesScores.b > seriesScores.a ? 'B' : 'TIE');
                if (seriesWinner === 'TIE') {
                    document.getElementById('ttt-match-status').textContent = `🤝 TIED!`;
                    addChatMessage('system', `🤝 SERIES TIED — ${seriesScores.a}-${seriesScores.b} with ${seriesScores.draws} draws. Tokens burned: ~${totalTokensBurned}`);
                    saveMatchHistory({ game: 'tictactoe', modelA: config.modelA, modelB: config.modelB, scoreA: seriesScores.a, scoreB: seriesScores.b, draws: seriesScores.draws, winner: 'TIE', tokensBurned: totalTokensBurned, timestamp: Date.now() }).then(() => { if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory(); });
                } else {
                    document.getElementById('ttt-match-status').textContent = `🏆 ${seriesWinner} WINS!`;
                    addChatMessage('system', `🏆🏆 SERIES OVER — Player ${seriesWinner} wins ${seriesScores.a}-${seriesScores.b} (draws: ${seriesScores.draws}). Tokens burned: ~${totalTokensBurned}`);
                    saveMatchHistory({ game: 'tictactoe', modelA: config.modelA, modelB: config.modelB, scoreA: seriesScores.a, scoreB: seriesScores.b, draws: seriesScores.draws, winner: seriesWinner, tokensBurned: totalTokensBurned, timestamp: Date.now() }).then(() => { if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory(); });
                }
                stopGame();
                turnInProgress = false;
                return;
            }

            gameNumber++;
            setTimeout(() => {
                if (!isRunning) return;
                board = Array(9).fill(null);
                firstPlayer = firstPlayer === 'a' ? 'b' : 'a'; // alternate who goes first
                currentTurn = firstPlayer;
                renderBoard();
                const firstName = firstPlayer === 'a' ? 'A' : 'B';
                addChatMessage('system', `🎮 Game ${gameNumber} begins! Player ${firstName} goes first. Series: A ${seriesScores.a} - ${seriesScores.b} B`);
                playTurn();
            }, 2000);
            turnInProgress = false;
            return;
        }

        // Switch turn
        currentTurn = opponent;
        updateStatusDots(llmStatus.a, llmStatus.b);

        // Schedule next turn
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate);
        }
        turnInProgress = false;
    } else if (result.move !== null && board[result.move] !== null) {
        // Invalid move (cell taken) — skip and give feedback (legitimate, opponent's turn)
        addChatMessage('error', `Player ${player.toUpperCase()} tried position ${result.move} but it's taken! Skipping turn.`);
        llmStatus[player] = 'ready';
        updateStatusDots(llmStatus.a, llmStatus.b);
        currentTurn = opponent;
        errorCount[player] = 0;
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate);
        }
        turnInProgress = false;
    } else {
        // Error or null move — RETRY same player, so the same player never
        // moves twice "in a row" just because the opponent responded badly.
        llmStatus[player] = 'ready';
        updateStatusDots(llmStatus.a, llmStatus.b);

        errorCount[player] = (errorCount[player] || 0) + 1;
        if (errorCount[player] < config.maxRetries) {
            addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid move — retrying (${errorCount[player]}/${config.maxRetries}).`);
            if (isRunning && !isPaused && !matchOver) {
                llmTimeoutId = setTimeout(playTurn, config.tickRate * 1.5);
            }
            turnInProgress = false;
            return;
        }

        // Exhausted retries — hand turn to opponent and reset the counter.
        addChatMessage('error', `Player ${player.toUpperCase()} keeps failing — skipping their turn.`);
        currentTurn = opponent;
        errorCount[player] = 0;
        if (isRunning && !isPaused && !matchOver) {
            llmTimeoutId = setTimeout(playTurn, config.tickRate);
        }
        turnInProgress = false;
    }
}

// --- Match control ---
export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpointA) { alert('Please enter an API endpoint for Player A.'); return; }
    if (!config.endpointB) { alert('Please enter an API endpoint for Player B.'); return; }

    board = Array(9).fill(null);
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
    showMatchHeader('tictactoe', `best of ${config.bestOf} · game 1`);

    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';
    document.getElementById('pong-game-container').style.display = 'none';
    document.getElementById('ttt-game-container').style.display = 'flex';
    document.getElementById('battleship-game-container').style.display = 'none';
    document.getElementById('connect4-game-container').style.display = 'none';

    document.getElementById('chat-log').innerHTML = '';
    updateTokenCounter(0);
    updateStatusDots('ready', 'ready');
    renderBoard();

    addChatMessage('system', `Tic-Tac-Toe series started! Best of ${config.bestOf}. Player A (${config.modelA}) as X vs Player B (${config.modelB}) as O. Let the token burning begin! 🔥`);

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
    board = Array(9).fill(null);
    firstPlayer = 'a';
    currentTurn = firstPlayer;
    matchOver = false;
    seriesScores = { a: 0, b: 0, draws: 0 };
    gameNumber = 1;
    resetErrorCount();
    clearHistory();
    renderBoard();
    document.getElementById('ttt-match-status').textContent = `G1/${config.bestOf}`;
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
