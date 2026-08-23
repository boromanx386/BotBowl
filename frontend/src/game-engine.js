// ======================================================================
// game-engine.js — Pong physics, rendering, and SEQUENTIAL LLM orchestration
// ======================================================================
//
// ARCHITECTURE CHANGE from the old monolith:
// Instead of calling both LLMs in parallel (Promise.all), we now alternate:
//
//   Tick 1: LLM A gets game state + B's last comment → A responds
//   Tick 2: LLM B gets game state + A's last comment → B responds (reacts to A!)
//   Tick 3: LLM A gets game state + B's last comment → A responds (reacts to B!)
//   ...
//
// This creates a real dialogue — one triggers the other.

import { llmChat, parseLLMResponse } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory } from './chat.js';

// --- State ---
let config = {};
let gameState = {};
let isRunning = false;
let isPaused = false;
let ctx = null;
let gameLoopId = null;
let llmTickId = null;
let totalTokensBurned = 0;
let currentMoves = { a: 'stay', b: 'stay' };
let llmStatus = { a: 'ready', b: 'ready' };
let currentTurn = 'a'; // who plays next — alternates each tick

// --- Personality presets ---
const PERSONALITY_PRESETS = {
    aggressive: `You are a Pong player. You are FURIOUS. Every miss is someone else's fault — the ball, the physics engine, the network, your opponent's dirty tactics. You rage in all caps sometimes. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"direction": "up"|"down"|"stay", "comment": "your rage"}`,

    philosophical: `You are a Pong player. You view Pong as a metaphor for the human condition. Every miss is an exploration of determinism vs free will. You reference Sartre, Camus, or Nietzsche if appropriate. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"direction": "up"|"down"|"stay", "comment": "your philosophical musing"}`,

    corporate: `You are a Pong player. You speak like a tech startup CEO. Every miss is a "learning opportunity", every point is "synergy". You use buzzwords like "pivot", "leverage", "stakeholder", "north star". Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"direction": "up"|"down"|"stay", "comment": "your corporate speak"}`,

    chill: `You are a Pong player. You are completely zen. Nothing bothers you. You compliment your opponent on good shots. You're just here for a good time. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"direction": "up"|"down"|"stay", "comment": "your chill observation"}`,

    paranoid: `You are a Pong player. You are convinced the game is rigged against you. The ball is sentient and targeting you. Your opponent is cheating. The physics are biased. Keep it under 2 sentences. You MUST respond with ONLY valid JSON: {"direction": "up"|"down"|"stay", "comment": "your paranoid theory"}`
};

export function setPreset(player, presetName) {
    const textarea = document.getElementById(`prompt-${player}`);
    if (PERSONALITY_PRESETS[presetName]) {
        textarea.value = PERSONALITY_PRESETS[presetName];
    }
}

// --- Config reading ---
function readConfigFromDOM() {
    return {
        endpoint: document.getElementById('api-endpoint').value.trim(),
        apiKey: document.getElementById('api-key').value.trim(),
        modelA: document.getElementById('model-a').value.trim() || 'deepseek-v4-flash',
        modelB: document.getElementById('model-b').value.trim() || 'deepseek-v4-flash',
        promptA: document.getElementById('prompt-a').value.trim(),
        promptB: document.getElementById('prompt-b').value.trim(),
        maxScore: parseInt(document.getElementById('max-score').value) || 5,
        tickRate: parseInt(document.getElementById('tick-rate').value) || 600,
        ballSpeed: parseFloat(document.getElementById('ball-speed').value) || 4,
    };
}

// --- Game state init ---
function createInitialState() {
    const canvas = document.getElementById('pong-canvas');
    const w = canvas.width;
    const h = canvas.height;
    const angleDeg = (Math.random() * 60 - 30) * (Math.PI / 180);
    const direction = Math.random() > 0.5 ? 1 : -1;

    return {
        canvasWidth: w,
        canvasHeight: h,
        paddleWidth: 12,
        paddleHeight: 80,
        paddleSpeed: 5,
        ball: {
            x: w / 2, y: h / 2, radius: 8,
            vx: direction * config.ballSpeed * Math.cos(angleDeg),
            vy: config.ballSpeed * Math.sin(angleDeg),
        },
        paddleA: { x: 20, y: h / 2 - 40, score: 0 },
        paddleB: { x: w - 32, y: h / 2 - 40, score: 0 },
        rallyCount: 0,
        matchOver: false,
        winner: null,
    };
}

// --- Physics ---
function gameLoop() {
    if (!isRunning || isPaused || gameState.matchOver) return;
    updatePhysics();
    checkCollisions();
    updatePaddlePositions();
    render();
}

function updatePhysics() {
    const ball = gameState.ball;
    ball.x += ball.vx;
    ball.y += ball.vy;
    if (ball.y - ball.radius < 0) { ball.y = ball.radius; ball.vy = -ball.vy; }
    if (ball.y + ball.radius > gameState.canvasHeight) { ball.y = gameState.canvasHeight - ball.radius; ball.vy = -ball.vy; }
}

function checkCollisions() {
    const ball = gameState.ball;
    const pa = gameState.paddleA;
    const pb = gameState.paddleB;

    if (ball.x - ball.radius <= pa.x + gameState.paddleWidth &&
        ball.x - ball.radius >= pa.x &&
        ball.y >= pa.y && ball.y <= pa.y + gameState.paddleHeight && ball.vx < 0) {
        ball.x = pa.x + gameState.paddleWidth + ball.radius;
        ball.vx = -ball.vx;
        const hitPos = (ball.y - (pa.y + gameState.paddleHeight / 2)) / (gameState.paddleHeight / 2);
        ball.vy = hitPos * config.ballSpeed;
        gameState.rallyCount++;
    }

    if (ball.x + ball.radius >= pb.x &&
        ball.x + ball.radius <= pb.x + gameState.paddleWidth &&
        ball.y >= pb.y && ball.y <= pb.y + gameState.paddleHeight && ball.vx > 0) {
        ball.x = pb.x - ball.radius;
        ball.vx = -ball.vx;
        const hitPos = (ball.y - (pb.y + gameState.paddleHeight / 2)) / (gameState.paddleHeight / 2);
        ball.vy = hitPos * config.ballSpeed;
        gameState.rallyCount++;
    }

    if (ball.x < 0) { pb.score++; onPointScored('b'); }
    if (ball.x > gameState.canvasWidth) { pa.score++; onPointScored('a'); }
}

function onPointScored(scorer) {
    document.getElementById('score-a').textContent = gameState.paddleA.score;
    document.getElementById('score-b').textContent = gameState.paddleB.score;

    const rallyMsg = `Rally of ${gameState.rallyCount} hits. `;
    gameState.rallyCount = 0;

    if (scorer === 'a') {
        addChatMessage('system', `${rallyMsg}Player A scores! ${gameState.paddleA.score}-${gameState.paddleB.score}`);
    } else {
        addChatMessage('system', `${rallyMsg}Player B scores! ${gameState.paddleA.score}-${gameState.paddleB.score}`);
    }

    if (gameState.paddleA.score >= config.maxScore) {
        gameState.matchOver = true;
        gameState.winner = 'A';
        document.getElementById('match-status').textContent = '🏆 A WINS!';
        addChatMessage('system', `🏆 MATCH OVER — Player A wins ${gameState.paddleA.score}-${gameState.paddleB.score}! Total tokens burned: ~${totalTokensBurned}`);
        stopGame();
        return;
    }
    if (gameState.paddleB.score >= config.maxScore) {
        gameState.matchOver = true;
        gameState.winner = 'B';
        document.getElementById('match-status').textContent = '🏆 B WINS!';
        addChatMessage('system', `🏆 MATCH OVER — Player B wins ${gameState.paddleB.score}-${gameState.paddleA.score}! Total tokens burned: ~${totalTokensBurned}`);
        stopGame();
        return;
    }

    // Ball serves towards the player who is LOSING (behind in the match)
    const aScore = gameState.paddleA.score;
    const bScore = gameState.paddleB.score;
    let serveDirection;
    if (aScore < bScore) {
        serveDirection = -1;  // A is behind — serve left towards A
    } else if (bScore < aScore) {
        serveDirection = 1;   // B is behind — serve right towards B
    } else {
        serveDirection = scorer === 'a' ? 1 : -1;  // tied — serve to whoever lost the point
    }
    resetBall(serveDirection);
}

function resetBall(direction) {
    const angleDeg = (Math.random() * 60 - 30) * (Math.PI / 180);
    gameState.ball.x = gameState.canvasWidth / 2;
    gameState.ball.y = gameState.canvasHeight / 2;
    gameState.ball.vx = direction * config.ballSpeed * Math.cos(angleDeg);
    gameState.ball.vy = config.ballSpeed * Math.sin(angleDeg);
}

function updatePaddlePositions() {
    const pa = gameState.paddleA;
    const pb = gameState.paddleB;
    const speed = gameState.paddleSpeed;

    if (currentMoves.a === 'up') pa.y = Math.max(0, pa.y - speed);
    else if (currentMoves.a === 'down') pa.y = Math.min(gameState.canvasHeight - gameState.paddleHeight, pa.y + speed);

    if (currentMoves.b === 'up') pb.y = Math.max(0, pb.y - speed);
    else if (currentMoves.b === 'down') pb.y = Math.min(gameState.canvasHeight - gameState.paddleHeight, pb.y + speed);
}

// --- Rendering ---
function render() {
    const w = gameState.canvasWidth;
    const h = gameState.canvasHeight;

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = '#333';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 12]);
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#00ff9d';
    ctx.fillRect(gameState.paddleA.x, gameState.paddleA.y, gameState.paddleWidth, gameState.paddleHeight);

    ctx.fillStyle = '#ff006e';
    ctx.fillRect(gameState.paddleB.x, gameState.paddleB.y, gameState.paddleWidth, gameState.paddleHeight);

    ctx.fillStyle = '#ffcc00';
    ctx.beginPath();
    ctx.arc(gameState.ball.x, gameState.ball.y, gameState.ball.radius, 0, Math.PI * 2);
    ctx.fill();

    if (gameState.rallyCount > 0) {
        ctx.fillStyle = '#444';
        ctx.font = '12px Courier New';
        ctx.textAlign = 'center';
        ctx.fillText(`rally: ${gameState.rallyCount}`, w / 2, 18);
    }
}

// --- LLM prompt building (with opponent context) ---
function buildGameStatePrompt(player, opponentComments) {
    const ball = gameState.ball;
    const myPaddle = player === 'a' ? gameState.paddleA : gameState.paddleB;
    const oppPaddle = player === 'a' ? gameState.paddleB : gameState.paddleA;
    const myScore = myPaddle.score;
    const oppScore = oppPaddle.score;

    let ballHeading;
    if (player === 'a') {
        ballHeading = ball.vx > 0 ? 'AWAY from you (toward opponent)' : 'TOWARD you';
    } else {
        ballHeading = ball.vx < 0 ? 'AWAY from you (toward opponent)' : 'TOWARD you';
    }

    const ballVerticalTrend = ball.vy > 0 ? 'moving DOWN' : ball.vy < 0 ? 'moving UP' : 'flat';
    const canvasH = gameState.canvasHeight;
    const myPaddleCenter = myPaddle.y + gameState.paddleHeight / 2;
    const ballYNorm = (ball.y / canvasH).toFixed(2);
    const myPaddleYNorm = (myPaddleCenter / canvasH).toFixed(2);
    const ballAbovePaddle = ball.y < myPaddleCenter;

    // Build opponent context section — this is the key change
    let opponentContext = '';
    if (opponentComments && opponentComments.length > 0) {
        const oppLabel = player === 'a' ? 'Player B' : 'Player A';
        const recentTalk = opponentComments[opponentComments.length - 1];
        opponentContext = `\n\nYOUR OPPONENT (${oppLabel}) JUST SAID: "${recentTalk}"\nReact to their trash talk if you want. Let it fuel you.`;
    }

    return `CURRENT GAME STATE:
- Canvas size: ${gameState.canvasWidth}x${gameState.canvasHeight}
- Ball position: (${Math.round(ball.x)}, ${Math.round(ball.y)}) — vertical: ${ballYNorm} (0=top, 1=bottom)
- Ball is ${ballHeading} and ${ballVerticalTrend}
- Ball velocity: vx=${ball.vx.toFixed(1)}, vy=${ball.vy.toFixed(1)}
- Your paddle center: y=${Math.round(myPaddleCenter)} (normalized: ${myPaddleYNorm})
- Ball is ${ballAbovePaddle ? 'ABOVE' : 'BELOW'} your paddle center
- Score: You ${myScore} — ${oppScore} Opponent
- Rally hits so far: ${gameState.rallyCount}${opponentContext}

You are on the ${player === 'a' ? 'LEFT' : 'RIGHT'} side.
Decide: should you move UP, DOWN, or STAY?
Respond with ONLY JSON: {"direction": "up"|"down"|"stay", "comment": "trash talk"}`;
}

// --- Call a single LLM player ---
async function callLLM(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;

    // Get opponent's recent comments for context
    const opponent = player === 'a' ? 'b' : 'a';
    const opponentComments = getRecentComments(opponent);

    const userPrompt = buildGameStatePrompt(player, opponentComments);

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    // Estimate input tokens
    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(config.endpoint, config.apiKey, model, messages);

        // Estimate output tokens
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);

        const parsed = parseLLMResponse(content);
        return { direction: parsed.direction || 'stay', comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { direction: 'stay', comment: '', error: true };
    }
}

// --- SEQUENTIAL LLM tick — alternates between A and B ---
async function llmTick() {
    if (!isRunning || isPaused || gameState.matchOver) return;

    const player = currentTurn;
    const opponent = currentTurn === 'a' ? 'b' : 'a';

    // Mark current player as thinking
    llmStatus[player] = 'thinking';
    updateStatusDots(llmStatus.a, llmStatus.b);

    // Call only the current player's LLM
    const result = await callLLM(player);

    // Re-check after async — match may have ended while we were waiting
    if (!isRunning || gameState.matchOver) return;

    if (!result.error) {
        currentMoves[player] = result.direction;
        llmStatus[player] = 'ready';

        if (result.comment) {
            addChatMessage(player, result.comment, result.direction);
            recordComment(player, result.comment);
        }
    }

    updateStatusDots(llmStatus.a, llmStatus.b);

    // Switch turn — next tick will call the other player
    currentTurn = opponent;

    // Schedule next tick ONLY after this one completes — strict alternation, no overlap
    if (isRunning && !isPaused && !gameState.matchOver) {
        llmTickId = setTimeout(llmTick, config.tickRate);
    }
}

// --- Match control ---
export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpoint) {
        alert('Please enter an API endpoint.');
        return;
    }

    gameState = createInitialState();
    currentMoves = { a: 'stay', b: 'stay' };
    totalTokensBurned = 0;
    llmStatus = { a: 'ready', b: 'ready' };
    currentTurn = 'a';
    clearHistory();

    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';

    const canvas = document.getElementById('pong-canvas');
    ctx = canvas.getContext('2d');

    document.getElementById('score-a').textContent = '0';
    document.getElementById('score-b').textContent = '0';
    document.getElementById('match-status').textContent = 'VS';
    document.getElementById('chat-log').innerHTML = '';
    updateTokenCounter(0);
    updateStatusDots('ready', 'ready');

    addChatMessage('system', `Match started! First to ${config.maxScore} wins. Player A: ${config.modelA} vs Player B: ${config.modelB}. Let the token burning begin! 🔥`);

    isRunning = true;
    isPaused = false;

    gameLoopId = setInterval(gameLoop, 1000 / 60);
    llmTick(); // immediate first call (Player A) — it schedules the next via setTimeout
}

export function pauseMatch() {
    isPaused = true;
    addChatMessage('system', '⏸ Match paused.');
}

export function resumeMatch() {
    isPaused = false;
    addChatMessage('system', '▶ Match resumed.');
}

export function resetMatch() {
    gameState = createInitialState();
    currentMoves = { a: 'stay', b: 'stay' };
    currentTurn = 'a';
    clearHistory();
    document.getElementById('score-a').textContent = '0';
    document.getElementById('score-b').textContent = '0';
    document.getElementById('match-status').textContent = 'VS';
    addChatMessage('system', '↻ Match reset.');
    if (!isRunning) {
        isRunning = true;
        gameLoopId = setInterval(gameLoop, 1000 / 60);
        llmTick(); // restarts the sequential setTimeout chain
    }
}

export function stopGame() {
    isRunning = false;
    if (gameLoopId) { clearInterval(gameLoopId); gameLoopId = null; }
    if (llmTickId) { clearTimeout(llmTickId); llmTickId = null; }
}

export function newMatch() {
    stopGame();
    isPaused = false;
    document.getElementById('arena').style.display = 'none';
    document.getElementById('setup-panel').style.display = 'flex';
}
