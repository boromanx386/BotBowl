// ======================================================================
// game-engine.js — Pong physics, rendering, and PARALLEL LLM orchestration
// ======================================================================
//
// Pong is real-time: both paddles must react to the ball every tick.
// Unlike turn-based games (TTT / Battleship / Connect 4), both LLMs are
// called in parallel via Promise.all — neither waits on the other.
//
// Trash talk still works: each player sees the opponent's comments from
// the *previous* tick (already recorded in chat history).

import { llmChat, parseLLMResponse, saveMatchHistory, readOpenRouterRouting, openRouterOptsFromConfig } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels, showMatchHeader, hideMatchHeader, showWinnerOverlay, hideWinnerOverlay } from './chat.js';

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
let llmTickInFlight = false;
let paddleSeekY = { a: null, b: null }; // target paddle-center Y; auto-brake so we don't slam walls
let lastMissDetail = { a: null, b: null }; // richer miss feedback for next prompt

// --- Personality presets ---
const PERSONALITY_PRESETS = {
    aggressive: `You play Pong. Paddle moves UP/DOWN only (not left/right). Be furious. Prefer "stay" when aligned with the ball. Your direction is HELD until the next tick — spamming up/down slams you into the wall. NEVER explain coords. ONLY JSON: {"direction":"up"|"down"|"stay","comment":"short trash talk"}`,

    philosophical: `You play Pong. Paddle moves UP/DOWN only. Prefer "stay" when aligned. Direction persists until next tick — don't overshoot. ONLY JSON: {"direction":"up"|"down"|"stay","comment":"short musing"}`,

    corporate: `You play Pong. Paddle moves UP/DOWN only. Prefer "stay" when aligned. Don't overshoot. ONLY JSON: {"direction":"up"|"down"|"stay","comment":"short buzzwords"}`,

    chill: `You play Pong. Paddle moves UP/DOWN only. Prefer "stay" when aligned. Don't overshoot. ONLY JSON: {"direction":"up"|"down"|"stay","comment":"short chill line"}`,

    paranoid: `You play Pong. Paddle moves UP/DOWN only. Prefer "stay" when aligned. Don't slam into the wall. ONLY JSON: {"direction":"up"|"down"|"stay","comment":"short jab"}`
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
        endpointA: document.getElementById('endpoint-a').value.trim(),
        apiKeyA: document.getElementById('apikey-a').value.trim(),
        endpointB: document.getElementById('endpoint-b').value.trim(),
        apiKeyB: document.getElementById('apikey-b').value.trim(),
        modelA: document.getElementById('model-a').value.trim() || 'deepseek-v4-flash',
        modelB: document.getElementById('model-b').value.trim() || 'deepseek-v4-flash',
        promptA: document.getElementById('prompt-a').value.trim(),
        promptB: document.getElementById('prompt-b').value.trim(),
        maxScore: parseInt(document.getElementById('max-score').value) || 5,
        tickRate: parseInt(document.getElementById('tick-rate').value) || 600,
        ballSpeed: Math.min(5, parseFloat(document.getElementById('ball-speed').value) || 3), // hard cap: 5 is max speed
        timeoutMs: 30000,
        ...readOpenRouterRouting(),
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
    refreshSeekTargets();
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
        lastResult.a = 'hit';
    }

    if (ball.x + ball.radius >= pb.x &&
        ball.x + ball.radius <= pb.x + gameState.paddleWidth &&
        ball.y >= pb.y && ball.y <= pb.y + gameState.paddleHeight && ball.vx > 0) {
        ball.x = pb.x - ball.radius;
        ball.vx = -ball.vx;
        const hitPos = (ball.y - (pb.y + gameState.paddleHeight / 2)) / (gameState.paddleHeight / 2);
        ball.vy = hitPos * config.ballSpeed;
        gameState.rallyCount++;
        lastResult.b = 'hit';
    }

    if (ball.x < 0) {
        pb.score++;
        lastResult.a = 'miss';
        lastResult.b = 'hit';
        lastMissDetail.a = {
            paddleCenter: Math.round(pa.y + gameState.paddleHeight / 2),
            ballY: Math.round(ball.y),
            error: Math.round(ball.y - (pa.y + gameState.paddleHeight / 2)),
        };
        onPointScored('b');
    }
    if (ball.x > gameState.canvasWidth) {
        pa.score++;
        lastResult.b = 'miss';
        lastResult.a = 'hit';
        lastMissDetail.b = {
            paddleCenter: Math.round(pb.y + gameState.paddleHeight / 2),
            ballY: Math.round(ball.y),
            error: Math.round(ball.y - (pb.y + gameState.paddleHeight / 2)),
        };
        onPointScored('a');
    }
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
        saveMatchHistory({ game: 'pong', modelA: config.modelA, modelB: config.modelB, scoreA: gameState.paddleA.score, scoreB: gameState.paddleB.score, winner: 'A', tokensBurned: totalTokensBurned, timestamp: Date.now() }).then(() => { if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory(); });
        showWinnerOverlay({ title: `🏆 PLAYER A WINS`, score: `${gameState.paddleA.score} – ${gameState.paddleB.score}`, detail: `Match over. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
        stopGame();
        return;
    }
    if (gameState.paddleB.score >= config.maxScore) {
        gameState.matchOver = true;
        gameState.winner = 'B';
        document.getElementById('match-status').textContent = '🏆 B WINS!';
        addChatMessage('system', `🏆 MATCH OVER — Player B wins ${gameState.paddleB.score}-${gameState.paddleA.score}! Total tokens burned: ~${totalTokensBurned}`);
        saveMatchHistory({ game: 'pong', modelA: config.modelA, modelB: config.modelB, scoreA: gameState.paddleA.score, scoreB: gameState.paddleB.score, winner: 'B', tokensBurned: totalTokensBurned, timestamp: Date.now() }).then(() => { if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory(); });
        showWinnerOverlay({ title: `🏆 PLAYER B WINS`, score: `${gameState.paddleB.score} – ${gameState.paddleA.score}`, detail: `Match over. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
        stopGame();
        return;
    }

    // Ball serves towards the player who LOST the point
    // A scored → ball goes right to B (who lost) → direction = 1
    // B scored → ball goes left to A (who lost) → direction = -1
    const serveDirection = scorer === 'a' ? 1 : -1;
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
    const speed = gameState.paddleSpeed;
    const deadzone = Math.max(6, gameState.paddleHeight / 6);

    for (const player of ['a', 'b']) {
        const paddle = player === 'a' ? gameState.paddleA : gameState.paddleB;
        const center = paddle.y + gameState.paddleHeight / 2;
        const seek = paddleSeekY[player];
        let move = currentMoves[player];

        // Auto-brake ONLY — stop if continuing would overshoot the intercept target.
        // Does NOT flip direction or move when LLM said "stay".
        if (seek != null && move !== 'stay') {
            const diff = seek - center;
            if (Math.abs(diff) <= deadzone) {
                move = 'stay';
                currentMoves[player] = 'stay';
            } else if (move === 'up' && diff > 0) {
                // Already past target going up — brake
                move = 'stay';
                currentMoves[player] = 'stay';
            } else if (move === 'down' && diff < 0) {
                // Already past target going down — brake
                move = 'stay';
                currentMoves[player] = 'stay';
            }
        }

        if (move === 'up') {
            paddle.y = Math.max(0, paddle.y - speed);
        } else if (move === 'down') {
            paddle.y = Math.min(gameState.canvasHeight - gameState.paddleHeight, paddle.y + speed);
        }
    }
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

// --- Ball trajectory prediction ---
// Simulates ball physics forward until it reaches the target x (player's paddle x)
// Returns { predictedY, framesToArrive, bounces } or null if ball moving away
function predictBallAtX(targetX) {
    const ball = gameState.ball;
    const w = gameState.canvasWidth;
    const h = gameState.canvasHeight;

    // Ball must be heading toward targetX
    const movingToward = (targetX < ball.x && ball.vx < 0) || (targetX > ball.x && ball.vx > 0);
    if (!movingToward) return null;

    let x = ball.x, y = ball.y, vx = ball.vx, vy = ball.vy;
    let frames = 0;
    let bounces = 0;
    const maxFrames = 1000; // safety limit

    while (frames < maxFrames) {
        x += vx;
        y += vy;
        frames++;

        // Wall bounces (top/bottom)
        if (y - ball.radius < 0) { y = ball.radius; vy = -vy; bounces++; }
        if (y + ball.radius > h) { y = h - ball.radius; vy = -vy; bounces++; }

        // Check if we've reached targetX
        if (targetX < ball.x) {
            // Moving left — check if x <= targetX
            if (x <= targetX) return { predictedY: y, framesToArrive: frames, bounces };
        } else {
            // Moving right — check if x >= targetX
            if (x >= targetX) return { predictedY: y, framesToArrive: frames, bounces };
        }
    }
    return { predictedY: y, framesToArrive: frames, bounces };
}

// --- Track last hit/miss for feedback ---
let lastResult = { a: null, b: null }; // 'hit' | 'miss' | null

/**
 * Compute seek target + coach direction for a player.
 * Updates paddleSeekY so physics can auto-brake.
 */
function getPaddleAdvice(player) {
    const ball = gameState.ball;
    const myPaddle = player === 'a' ? gameState.paddleA : gameState.paddleB;
    const canvasH = gameState.canvasHeight;
    const myPaddleCenter = myPaddle.y + gameState.paddleHeight / 2;
    const myPaddleX = player === 'a'
        ? gameState.paddleA.x + gameState.paddleWidth
        : gameState.paddleB.x;

    const toward = player === 'a' ? ball.vx < 0 : ball.vx > 0;
    const prediction = toward ? predictBallAtX(myPaddleX) : null;

    let seekY;
    let coachDir = 'stay';
    let aligned = true;
    let diff = 0;
    let predY = null;

    if (prediction) {
        predY = prediction.predictedY;
        // Clamp seek into reachable paddle-center range
        const minC = gameState.paddleHeight / 2;
        const maxC = canvasH - gameState.paddleHeight / 2;
        seekY = Math.max(minC, Math.min(maxC, predY));
        diff = seekY - myPaddleCenter;
        const dead = gameState.paddleHeight / 3;
        if (Math.abs(diff) <= dead) {
            coachDir = 'stay';
            aligned = true;
        } else {
            coachDir = diff > 0 ? 'down' : 'up';
            aligned = false;
        }
    } else {
        // Ball away — gently recenter, don't chase ghosts
        seekY = canvasH / 2;
        diff = seekY - myPaddleCenter;
        if (Math.abs(diff) > gameState.paddleHeight / 2) {
            coachDir = diff > 0 ? 'down' : 'up';
            aligned = false;
        } else {
            coachDir = 'stay';
            aligned = true;
        }
    }

    paddleSeekY[player] = seekY;
    return {
        toward,
        prediction,
        seekY,
        predY,
        coachDir,
        aligned,
        diff,
        myPaddleCenter,
        canvasH,
        myPaddleX,
    };
}

// Refresh seek targets every physics frame so auto-brake tracks the ball
function refreshSeekTargets() {
    if (!gameState || gameState.matchOver) return;
    getPaddleAdvice('a');
    getPaddleAdvice('b');
}

// --- LLM prompt building (with opponent context + prediction + feedback) ---
function buildGameStatePrompt(player, opponentComments) {
    const ball = gameState.ball;
    const myPaddle = player === 'a' ? gameState.paddleA : gameState.paddleB;
    const advice = getPaddleAdvice(player);
    const myScore = myPaddle.score;
    const oppScore = (player === 'a' ? gameState.paddleB : gameState.paddleA).score;
    const canvasH = advice.canvasH;
    const canvasW = gameState.canvasWidth;

    const ballVerticalTrend = ball.vy > 0 ? 'DOWN' : ball.vy < 0 ? 'UP' : 'flat';

    let predictionBlock = '';
    let actionGuidance = '';

    if (advice.toward && advice.prediction) {
        const predY = Math.round(advice.predY);
        const diffRounded = Math.round(Math.abs(advice.diff));
        const framesLeft = advice.prediction.framesToArrive;
        const framesNeeded = Math.ceil(diffRounded / gameState.paddleSpeed);
        predictionBlock = `
INTERCEPT TARGET:
- Ball arrives at your paddle at y≈${predY} in ~${framesLeft} frames (${advice.prediction.bounces} wall bounce(s))
- Your paddle center is y=${Math.round(advice.myPaddleCenter)} (covers ${Math.round(myPaddle.y)}–${Math.round(myPaddle.y + gameState.paddleHeight)})
- Error: ${diffRounded}px ${advice.diff > 0 ? 'TOO HIGH (need DOWN)' : advice.diff < 0 ? 'TOO LOW (need UP)' : 'ALIGNED'}`;
        if (advice.aligned) {
            actionGuidance = `\n⭐ ADVICE: You are aligned — reply "stay". Holding up/down will overshoot into the wall.`;
        } else {
            actionGuidance = `\n⭐ ADVICE: Best reply right now is "${advice.coachDir}" toward y≈${Math.round(advice.seekY)}.`;
            actionGuidance += `\n  You need ~${framesNeeded} frames; ball arrives in ~${framesLeft} — ${framesNeeded <= framesLeft ? 'reachable' : 'LATE'}.`;
            actionGuidance += `\n  Your direction is held until the next tick — one "${advice.coachDir}" is enough; switch to "stay" once near.`;
        }
    } else {
        predictionBlock = `\nBall is AWAY from you (going to opponent).`;
        actionGuidance = advice.aligned
            ? `\n⭐ ADVICE: Recentered — reply "stay".`
            : `\n⭐ ADVICE: Soft recenter with "${advice.coachDir}", then "stay". Do NOT hold direction into the wall.`;
    }

    let feedbackBlock = '';
    if (lastResult[player] === 'miss' && lastMissDetail[player]) {
        const m = lastMissDetail[player];
        const side = m.error > 0 ? 'TOO HIGH (paddle above ball)' : m.error < 0 ? 'TOO LOW (paddle below ball)' : 'close but missed';
        feedbackBlock = `\n\nFEEDBACK — YOU MISSED:
- Ball was at y=${m.ballY}, your paddle center at y=${m.paddleCenter} (${side}, error ${m.error}px).
- Next time track the INTERCEPT TARGET and STAY when aligned. Do not hold up/down into the wall.`;
        lastMissDetail[player] = null;
        lastResult[player] = null;
    } else if (lastResult[player] === 'hit') {
        feedbackBlock = `\n\nFEEDBACK: You HIT — good. Keep centering on the intercept target.`;
        lastResult[player] = null;
    }

    let opponentContext = '';
    if (opponentComments && opponentComments.length > 0) {
        const recentTalk = opponentComments[opponentComments.length - 1];
        if (recentTalk && recentTalk.length < 160) {
            const oppLabel = player === 'a' ? 'B' : 'A';
            opponentContext = `\nOpponent (${oppLabel}) said: "${recentTalk}"`;
        }
    }

    return `Pong — you are Player ${player.toUpperCase()} on the ${player === 'a' ? 'LEFT' : 'RIGHT'} side.
CONTROLS: "up" = toward TOP (y decreases), "down" = toward BOTTOM (y increases), "stay" = hold.
IMPORTANT: Your chosen direction is HELD until your next reply (~${config.tickRate}ms). Holding up/down too long SLAMS you into the top/bottom wall. Prefer "stay" once near the target.

Score You ${myScore} — ${oppScore} Opp | Rally ${gameState.rallyCount}
Ball (${Math.round(ball.x)}, ${Math.round(ball.y)}) vx=${ball.vx.toFixed(1)} vy=${ball.vy.toFixed(1)} (${ballVerticalTrend})
Canvas ${canvasW}×${canvasH} (y=0 TOP … y=${canvasH} BOTTOM)
${predictionBlock}${actionGuidance}${feedbackBlock}${opponentContext}

OUTPUT: ONE JSON only. No analysis.
Example: {"direction":"${advice.coachDir}","comment":"Mine."}`;
}

/** Record seek target for auto-brake only — does NOT override LLM direction. */
function noteSeekTarget(player) {
    const advice = getPaddleAdvice(player);
    paddleSeekY[player] = advice.seekY;
    return advice;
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
        const endpoint = player === 'a' ? config.endpointA : config.endpointB;
        const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });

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

// --- PARALLEL LLM tick — both paddles react every tick ---
async function llmTick() {
    if (!isRunning || isPaused || gameState.matchOver) return;
    if (llmTickInFlight) return; // don't stack overlapping ticks
    llmTickInFlight = true;

    llmStatus = { a: 'thinking', b: 'thinking' };
    updateStatusDots(llmStatus.a, llmStatus.b);

    // Snapshot opponent comments *before* this tick so both see prior trash talk
    const [resultA, resultB] = await Promise.all([callLLM('a'), callLLM('b')]);

    llmTickInFlight = false;

    // Re-check after async — match may have ended while we were waiting
    if (!isRunning || gameState.matchOver) return;

    if (!resultA.error) {
        noteSeekTarget('a');
        let dir = (resultA.direction || 'stay').toLowerCase();
        if (dir !== 'up' && dir !== 'down' && dir !== 'stay') dir = 'stay';
        currentMoves.a = dir;
        llmStatus.a = 'ready';
        if (resultA.comment) {
            addChatMessage('a', resultA.comment, dir);
            recordComment('a', resultA.comment);
        } else {
            addChatMessage('a', '…', dir);
        }
    }

    if (!resultB.error) {
        noteSeekTarget('b');
        let dir = (resultB.direction || 'stay').toLowerCase();
        if (dir !== 'up' && dir !== 'down' && dir !== 'stay') dir = 'stay';
        currentMoves.b = dir;
        llmStatus.b = 'ready';
        if (resultB.comment) {
            addChatMessage('b', resultB.comment, dir);
            recordComment('b', resultB.comment);
        } else {
            addChatMessage('b', '…', dir);
        }
    }

    updateStatusDots(llmStatus.a, llmStatus.b);

    if (isRunning && !isPaused && !gameState.matchOver) {
        llmTickId = setTimeout(llmTick, config.tickRate);
    }
}

// --- Match control ---
export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpointA) {
        alert('Please enter an API endpoint for Player A.');
        return;
    }
    if (!config.endpointB) {
        alert('Please enter an API endpoint for Player B.');
        return;
    }

    // Kill any leaked interval/timeout from a previous match — orphaned game loops
    // kept running forever and made the ball faster with every new match.
    stopGame();

    gameState = createInitialState();
    currentMoves = { a: 'stay', b: 'stay' };
    paddleSeekY = { a: null, b: null };
    lastMissDetail = { a: null, b: null };
    lastResult = { a: null, b: null };
    totalTokensBurned = 0;
    llmStatus = { a: 'ready', b: 'ready' };
    llmTickInFlight = false;
    clearHistory();
    setPlayerModels(config.modelA, config.modelB);
    showMatchHeader('pong', `first to ${config.maxScore}`);

    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';
    document.getElementById('pong-game-container').style.display = 'flex';
    document.getElementById('ttt-game-container').style.display = 'none';
    document.getElementById('battleship-game-container').style.display = 'none';
    document.getElementById('connect4-game-container').style.display = 'none';
    document.getElementById('hangman-game-container').style.display = 'none';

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
    llmTick(); // both paddles fire immediately; schedules next tick after Promise.all
}

export function pauseMatch() {
    isPaused = true;
    addChatMessage('system', '⏸ Match paused.');
}

export function resumeMatch() {
    isPaused = false;
    addChatMessage('system', '▶ Match resumed.');
    // Clear any pending tick first so resume can't spawn a second parallel llmTick chain
    if (llmTickId) { clearTimeout(llmTickId); llmTickId = null; }
    if (isRunning && !gameState.matchOver && !llmTickInFlight) {
        llmTick();
    }
}

export function resetMatch() {
    gameState = createInitialState();
    currentMoves = { a: 'stay', b: 'stay' };
    paddleSeekY = { a: null, b: null };
    lastMissDetail = { a: null, b: null };
    lastResult = { a: null, b: null };
    llmTickInFlight = false;
    clearHistory();
    document.getElementById('score-a').textContent = '0';
    document.getElementById('score-b').textContent = '0';
    document.getElementById('match-status').textContent = 'VS';
    addChatMessage('system', '↻ Match reset.');
    if (gameLoopId) { clearInterval(gameLoopId); gameLoopId = null; } // never leave an orphaned loop running
    if (!isRunning || !gameLoopId) {
        isRunning = true;
        gameLoopId = setInterval(gameLoop, 1000 / 60);
    }
    if (!llmTickInFlight && !llmTickId) {
        llmTick();
    }
}

export function stopGame() {
    isRunning = false;
    llmTickInFlight = false;
    if (gameLoopId) { clearInterval(gameLoopId); gameLoopId = null; }
    if (llmTickId) { clearTimeout(llmTickId); llmTickId = null; }
}

export function newMatch() {
    stopGame();
    isPaused = false;
    hideMatchHeader();
    document.getElementById('arena').style.display = 'none';
    document.getElementById('setup-panel').style.display = 'flex';
}
