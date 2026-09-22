// ======================================================================
// hangman-engine.js — Hangman with LLM players (turn-based, classic)
// ======================================================================
//
// Classic Hangman, LLM vs LLM, in a best-of-N series of ROUNDS.
//
// Each round has asymmetric roles that alternate every round:
//   WORDMASTER — picks a secret English word (4-8 letters)
//   GUESSER    — tries to guess it, classic style:
//                10 attempts. Each attempt = guess a LETTER, then guess
//                the WHOLE WORD (optional — only when confident). If the
//                word is guessed → guesser wins. If 10 attempts run out
//                → wordmaster wins.
//
// Roles swap each round for fairness (A wordmaster → B guesses, then
// B wordmaster → A guesses, ...). First player to majority wins the series.

import { llmChat, parseHangmanWordResponse, parseHangmanLetterResponse, parseHangmanWordGuessResponse, saveMatchHistory, readOpenRouterRouting, openRouterOptsFromConfig } from './llm-client.js';
import { addChatMessage, updateTokenCounter, updateStatusDots, recordComment, getRecentComments, clearHistory, setPlayerModels, showMatchHeader, hideMatchHeader, updateMatchHeaderRules, showWinnerOverlay, hideWinnerOverlay } from './chat.js';

// --- State ---
let config = {};
let secretWord = '';
let wordMask = [];        // revealed letters (char) or null (hidden)
let revealed = [];        // letters guessed and found
let wrong = [];           // letters guessed and wrong
let attemptsLeft = 10;    // generous 10 attempts
let isRunning = false;
let isPaused = false;
let totalTokensBurned = 0;
let llmStatus = { a: 'ready', b: 'ready' };
let roundPhase = 'word';  // 'word' | 'letter' | 'wordguess'
let wordmaster = 'a';     // who picks the word this round
let guesser = 'b';        // who guesses this round
let roundNumber = 1;
let matchOver = false;
let seriesScores = { a: 0, b: 0, draws: 0 };
let llmTimeoutId = null;
let turnInProgress = false;
let errorCount = { a: 0, b: 0 };

// --- Fallback word bank (used if the wordmaster LLM keeps failing) ---
const FALLBACK_WORDS = ['apple', 'brain', 'candle', 'dragon', 'ember', 'forest', 'guitar', 'harbor', 'island', 'jungle', 'knight', 'ladder', 'magnet', 'nectar', 'ocean', 'puzzle', 'quartz', 'rocket', 'silver', 'temple', 'umbrella', 'violet', 'window', 'yellow', 'zephyr'];

// --- Personality presets (Hangman-specific) ---
const PERSONALITY_PRESETS = {
    aggressive: `You are playing Hangman. You are FURIOUS and competitive. As wordmaster you pick a devious word and mock the guesser. As guesser you taunt the wordmaster. Every miss is "lucky", every hit is skill. Keep trash talk under 2 sentences. Always respond with ONLY valid JSON.`,

    philosophical: `You are playing Hangman. You view it as a metaphor for knowledge vs mystery — each letter a glimpse of truth, each wrong guess a lesson. Reference philosophers when appropriate. Keep it under 2 sentences. Always respond with ONLY valid JSON.`,

    corporate: `You are playing Hangman. You speak like a tech CEO. Picking a word is a "strategic asset", guessing is "leveraging insights", a win is "synergy", a loss is a "learning opportunity". Use buzzwords. Keep it under 2 sentences. Always respond with ONLY valid JSON.`,

    chill: `You are playing Hangman. You are completely zen. You compliment clever guesses, stay calm, and are just here for a good time. Keep it under 2 sentences. Always respond with ONLY valid JSON.`,

    paranoid: `You are playing Hangman. You are convinced the game is rigged. The word is out to get you, the guesser is cheating, the letters are biased. Keep it under 2 sentences. Always respond with ONLY valid JSON.`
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
        bestOf: (() => {
            let b = parseInt(document.getElementById('hm-best-of')?.value) || 2;
            b = Math.min(6, Math.max(2, b));
            return b % 2 === 0 ? b : b - 1; // hangman series are even (2, 4, 6) for fairness
        })(),
        tickRate: parseInt(document.getElementById('hm-tick-rate')?.value) || 1200,
        maxRetries: 3,
        timeoutMs: 60000,
        ...readOpenRouterRouting(),
    };
}

function resetErrorCount() {
    errorCount = { a: 0, b: 0 };
}

function opponentOf(player) {
    return player === 'a' ? 'b' : 'a';
}

// --- Word display helpers ---
function wordDisplay() {
    if (wordMask.length === 0) return '—';
    return wordMask.map(m => m || '_').join(' ');
}

// Censors the wordmaster's comment before it reaches the guesser, so the
// secret word (or obvious synonyms) can't leak through trash talk.
function censorComment(comment, word) {
    if (!comment) return comment;
    const w = (word || '').toLowerCase();
    let out = comment;
    if (w) {
        // Replace the exact secret word (case-insensitive)
        out = out.replace(new RegExp(`\\b${w}\\b`, 'gi'), '_____');
        // Replace letter patterns like "5-letter word" / "starts with c"
        const letters = w.split('');
        for (const ch of letters) {
            out = out.replace(new RegExp(`\\b${ch}(?:-|\\s)?letter\\b`, 'gi'), '_____-letter');
        }
    }
    return out;
}

// --- Build prompts ---
function buildWordPrompt(player) {
    const opp = opponentOf(player);
    const oppComments = getRecentComments(opp);
    let oppContext = '';
    if (oppComments.length > 0) {
        oppContext = `\n\nYOUR GUESSER (${opp.toUpperCase()}) JUST SAID: "${oppComments[oppComments.length - 1]}"\nReact to their trash talk if you want.`;
    }
    return `CURRENT HANGMAN GAME — Round ${roundNumber} (Series: ${player.toUpperCase()} ${player === 'a' ? seriesScores.a : seriesScores.b} - ${opp.toUpperCase()} ${player === 'a' ? seriesScores.b : seriesScores.a})
- You are Player ${player.toUpperCase()}. This round you are the WORDMASTER.
- Pick a secret ENGLISH word, 4 to 8 letters long, a common noun (no proper nouns, no spaces, no hyphens).
- The guesser will try to guess it letter by letter, then whole-word, over 10 attempts.
- Pick a word that's fair but not trivial.
- IMPORTANT: your trash-talk comment must NEVER contain the secret word, any of its letters as hints, or obvious synonyms. Never spoil the word.${oppContext}

Respond with ONLY valid JSON: {"word": "yoursecretword", "comment": "trash talk under 2 sentences"}`;
}

function buildLetterPrompt(player) {
    const opp = opponentOf(player);
    const oppComments = getRecentComments(opp);
    let oppContext = '';
    if (oppComments.length > 0) {
        // Censor the wordmaster's comment so the secret word can't leak
        const censored = censorComment(oppComments[oppComments.length - 1], secretWord);
        oppContext = `\n\nYOUR OPPONENT (${opp.toUpperCase()}, the WORDMASTER) JUST SAID: "${censored}"\nReact to their trash talk if you want.`;
    }
    const attemptsUsed = 10 - attemptsLeft;
    return `CURRENT HANGMAN GAME — Round ${roundNumber}, Attempt ${Math.min(attemptsUsed + 1, 10)}/10
- You are Player ${player.toUpperCase()}. This round you are the GUESSER.
- Secret word has ${secretWord ? secretWord.length : '?'} letters: ${wordDisplay()}
- Letters found: ${revealed.length ? revealed.join(', ') : 'none so far'}
- Wrong letters: ${wrong.length ? wrong.join(', ') : 'none'}
- Attempts left: ${attemptsLeft}
${oppContext}
Guess ONE letter (a-z) that you think is in the word. Do not guess a letter already tried.

IMPORTANT: EVERY letter you guess — hit or miss — costs exactly one attempt. You have ${attemptsLeft} letter tries this round, no more. Spend them wisely.

Return with ONLY ONE JSON: {"letter":"x", "comment":"trash talk under 2 sentences"}`;
}

function buildWordGuessPrompt(player) {
    const opp = opponentOf(player);
    const oppComments = getRecentComments(opp);
    let oppContext = '';
    if (oppComments.length > 0) {
        // Censor the wordmaster's comment so the secret word can't leak
        const censored = censorComment(oppComments[oppComments.length - 1], secretWord);
        oppContext = `\n\nYOUR OPPONENT (${opp.toUpperCase()}, the WORDMASTER) JUST SAID: "${censored}"\nReact to their trash talk if you want.`;
    }
    const attemptsUsed = 10 - attemptsLeft;
    return `CURRENT HANGMAN GAME — Round ${roundNumber}, Attempt ${Math.min(attemptsUsed, 10)}/10
- You are Player ${player.toUpperCase()}. This round you are the GUESSER.
- Secret word has ${secretWord.length} letters: ${wordDisplay()}
- Letters found: ${revealed.length ? revealed.join(', ') : 'none'}
- Wrong letters: ${wrong.length ? wrong.join(', ') : 'none'}
- Attempts left: ${attemptsLeft}
${oppContext}
Now guess the ENTIRE word (${secretWord.length} letters, all lowercase) — ONLY if you are fairly confident. A wrong word guess is FREE (no attempt lost), but reveals nothing.
- If you are confident: return {"guess":"thewholeword","comment":"trash talk under 2 sentences"}
- If you are NOT confident yet: return {"guess":null,"comment":"trash talk under 2 sentences"} — you keep all your letter attempts.

Return ONLY ONE of those JSON shapes, nothing else.`;
}

// --- LLM calls ---
async function callLLMWord(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const userPrompt = buildWordPrompt(player);
    const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);
        const parsed = parseHangmanWordResponse(content);
        return { word: parsed.word, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { word: null, comment: '', error: true };
    }
}

async function callLLMLetter(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const userPrompt = buildLetterPrompt(player);
    const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);
        const parsed = parseHangmanLetterResponse(content, [...revealed, ...wrong]);
        return { letter: parsed.letter, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage('error', `Player ${player.toUpperCase()} API error: ${error}`);
        return { letter: null, comment: '', error: true };
    }
}

async function callLLMWordGuess(player) {
    const model = player === 'a' ? config.modelA : config.modelB;
    const systemPrompt = player === 'a' ? config.promptA : config.promptB;
    const endpoint = player === 'a' ? config.endpointA : config.endpointB;
    const apiKey = player === 'a' ? config.apiKeyA : config.apiKeyB;

    const userPrompt = buildWordGuessPrompt(player);
    const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];

    const inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
    totalTokensBurned += inputTokens;
    updateTokenCounter(totalTokensBurned);

    try {
        const content = await llmChat(endpoint, apiKey, model, messages, { ...openRouterOptsFromConfig(config, player), timeoutMs: config.timeoutMs });
        const outputTokens = Math.ceil(content.length / 4);
        totalTokensBurned += outputTokens;
        updateTokenCounter(totalTokensBurned);
        const parsed = parseHangmanWordGuessResponse(content);
        return { word: parsed.word, comment: parsed.comment || '', raw: content };
    } catch (error) {
        llmStatus[player] = 'error';
        updateStatusDots(llmStatus.a, llmStatus.b);
        addChatMessage(player, `Player ${player.toUpperCase()} API error: ${error}`);
        return { word: null, comment: '', error: true };
    }
}

// --- Render ---
function renderBoard() {
    const wordEl = document.getElementById('hm-word');
    if (wordEl) wordEl.textContent = wordDisplay();

    // Highlight the word in red when it's been revealed (guesser ran out of attempts)
    const fullyRevealed = wordMask.length > 0 && wordMask.every((c) => c !== null);
    if (wordEl) {
        if (fullyRevealed && attemptsLeft <= 0) wordEl.classList.add('hm-word-reveal');
        else wordEl.classList.remove('hm-word-reveal');
    }

    const g = document.getElementById('hm-guessed');
    if (g) g.textContent = revealed.length ? revealed.join(', ') : '—';

    const w = document.getElementById('hm-wrong');
    if (w) w.textContent = wrong.length ? wrong.join(', ') : '—';

    const a = document.getElementById('hm-attempts');
    if (a) a.textContent = attemptsLeft;

    const roles = document.getElementById('hm-roles');
    if (roles) roles.textContent = `✏️ ${wordmaster.toUpperCase()} sets the word · 🎯 ${guesser.toUpperCase()} guesses`;

    const sbA = document.getElementById('hm-score-a');
    const sbB = document.getElementById('hm-score-b');
    const status = document.getElementById('hm-match-status');
    if (sbA) sbA.textContent = seriesScores.a;
    if (sbB) sbB.textContent = seriesScores.b;
    if (status) {
        if (matchOver) status.textContent = '🏆 DONE';
        else status.textContent = `R${roundNumber}/${config.bestOf}`;
    }
    updateMatchHeaderRules(`best of ${config.bestOf} · round ${roundNumber}`);
}

// --- Series helpers ---
function seriesIsComplete() {
    // Even series (2,4,6): majority is half+1, so nobody clinches early and
    // each player gets an equal number of wordmaster turns. A 1-1 / 2-2 score
    // ends as a TIE once all rounds are played.
    const needed = Math.floor(config.bestOf / 2) + 1;
    const played = seriesScores.a + seriesScores.b + seriesScores.draws;
    return seriesScores.a >= needed || seriesScores.b >= needed || played >= config.bestOf;
}

function seriesWinnerLabel() {
    if (seriesScores.a > seriesScores.b) return 'A';
    if (seriesScores.b > seriesScores.a) return 'B';
    return 'TIE';
}

function endSeries(winner) {
    matchOver = true;
    if (winner === 'TIE') {
        document.getElementById('hm-match-status').textContent = '🤝 TIED!';
        addChatMessage('system', `🤝 SERIES TIED — ${seriesScores.a}-${seriesScores.b}. Tokens burned: ~${totalTokensBurned}`);
        showWinnerOverlay({ title: '🤝 SERIES TIED', score: `${seriesScores.a} – ${seriesScores.b}`, detail: `${config.modelA} vs ${config.modelB}. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
    } else {
        document.getElementById('hm-match-status').textContent = `🏆 ${winner} WINS!`;
        addChatMessage('system', `🏆🏆 SERIES OVER — Player ${winner} wins ${seriesScores.a}-${seriesScores.b}! Tokens burned: ~${totalTokensBurned}`);
        showWinnerOverlay({ title: `🏆 PLAYER ${winner} WINS THE SERIES`, score: `${seriesScores.a} – ${seriesScores.b}`, detail: `${config.modelA} vs ${config.modelB}. ~${totalTokensBurned.toLocaleString()} tokens burned.` });
    }
    saveMatchHistory({
        game: 'hangman',
        modelA: config.modelA,
        modelB: config.modelB,
        scoreA: seriesScores.a,
        scoreB: seriesScores.b,
        draws: seriesScores.draws,
        winner,
        tokensBurned: totalTokensBurned,
        timestamp: Date.now(),
    }).then(() => {
        if (typeof window.renderMatchHistory === 'function') window.renderMatchHistory();
    });
    stopGame();
}

function endRound(winner) {
    seriesScores[winner]++;
    renderBoard(); // sync the scoreboard header immediately
    addChatMessage('system', `🏆 Round ${roundNumber} → Player ${winner.toUpperCase()} wins! Series: A ${seriesScores.a} - ${seriesScores.b} B`);
    if (seriesIsComplete()) {
        endSeries(seriesWinnerLabel());
        return;
    }
    startNextRound();
}

function startNextRound() {
    roundNumber++;
    setTimeout(() => {
        if (!isRunning) return;
        // swap roles
        const tmp = wordmaster;
        wordmaster = guesser;
        guesser = tmp;
        secretWord = '';
        wordMask = [];
        revealed = [];
        wrong = [];
        attemptsLeft = 10;
        resetErrorCount();
        roundPhase = 'word';
        renderBoard();
        addChatMessage('system', `🎮 Round ${roundNumber} begins! ${wordmaster.toUpperCase()} is WORDMASTER, ${guesser.toUpperCase()} is GUESSER.`);
        playRoundPhase();
    }, 2000);
}

// --- Play one phase of a round ---
async function playRoundPhase() {
    if (!isRunning || isPaused || matchOver) return;
    if (turnInProgress) return;
    turnInProgress = true;

    if (roundPhase === 'word') {
        const player = wordmaster;
        llmStatus[player] = 'thinking';
        updateStatusDots(llmStatus.a, llmStatus.b);
        const res = await callLLMWord(player);

        if (!isRunning || isPaused || matchOver) { turnInProgress = false; return; }

        if (!res.error && res.word) {
            secretWord = res.word.toLowerCase();
            wordMask = Array(secretWord.length).fill(null);
            revealed = [];
            wrong = [];
            attemptsLeft = 10;
            llmStatus[player] = 'ready';
            if (res.comment) {
                addChatMessage(player, res.comment, `word: ${secretWord.length} letters`);
                recordComment(player, res.comment);
            }
            renderBoard();
            addChatMessage('system', `✏️ ${player.toUpperCase()} picked a ${secretWord.length}-letter word. ${guesser.toUpperCase()} guesses!`);
            roundPhase = 'letter';
            scheduleNext();
            turnInProgress = false;
            return;
        } else {
            // retry / fallback
            llmStatus[player] = 'ready';
            updateStatusDots(llmStatus.a, llmStatus.b);
            errorCount[player] = (errorCount[player] || 0) + 1;
            if (errorCount[player] < config.maxRetries) {
                addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid word — retrying (${errorCount[player]}/${config.maxRetries}).`);
                scheduleNext(1.5);
                turnInProgress = false;
                return;
            }
            addChatMessage('error', `Player ${player.toUpperCase()} keeps failing — picking a fallback word.`);
            secretWord = FALLBACK_WORDS[Math.floor(Math.random() * FALLBACK_WORDS.length)];
            wordMask = Array(secretWord.length).fill(null);
            revealed = [];
            wrong = [];
            attemptsLeft = 10;
            errorCount[player] = 0;
            renderBoard();
            addChatMessage('system', `🔮 Fallback word picked (${secretWord.length} letters). ${guesser.toUpperCase()} guesses!`);
            roundPhase = 'letter';
            scheduleNext();
            turnInProgress = false;
            return;
        }
    }

    if (roundPhase === 'letter') {
        const player = guesser;
        llmStatus[player] = 'thinking';
        updateStatusDots(llmStatus.a, llmStatus.b);
        const res = await callLLMLetter(player);

        if (!isRunning || isPaused || matchOver) { turnInProgress = false; return; }

        if (!res.error && res.letter) {
            const letter = res.letter.toLowerCase();
            const already = [...revealed, ...wrong].includes(letter);
            let found = false;
            if (!already) {
                for (let i = 0; i < secretWord.length; i++) {
                    if (secretWord[i] === letter) { wordMask[i] = letter; found = true; }
                }
                if (found) revealed.push(letter);
                else wrong.push(letter);
            }
            llmStatus[player] = 'ready';
            if (res.comment) {
                addChatMessage(player, res.comment, `letter ${letter}`);
                recordComment(player, res.comment);
            }
            renderBoard();
            // EVERY letter try costs exactly one attempt — hit or miss.
            // 10 letter tries per round, no more, no matter what.
            attemptsLeft--;
            if (already) {
                addChatMessage('system', `${playerName(player)} guessed '${letter}' — already tried (${attemptsLeft} attempts left)`);
            } else if (found) {
                addChatMessage('system', `${playerName(player)} guessed '${letter}' — ✅ hit! (${attemptsLeft} attempts left)`);
            } else {
                addChatMessage('system', `${playerName(player)} guessed '${letter}' — ❌ miss. (${attemptsLeft} attempts left)`);
            }
            if (attemptsLeft <= 0) {
                // Reveal the secret word in the canvas before ending the round
                for (let i = 0; i < secretWord.length; i++) wordMask[i] = secretWord[i];
                renderBoard();
                addChatMessage('system', `💀 ${playerName(player)} ran out of attempts. The word was '${secretWord}'.`);
                endRound(wordmaster);
                turnInProgress = false;
                return;
            }
            roundPhase = 'wordguess';
            scheduleNext();
            turnInProgress = false;
            return;
        } else {
            llmStatus[player] = 'ready';
            updateStatusDots(llmStatus.a, llmStatus.b);
            errorCount[player] = (errorCount[player] || 0) + 1;
            if (errorCount[player] < config.maxRetries) {
                addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid letter — retrying (${errorCount[player]}/${config.maxRetries}).`);
                scheduleNext(1.5);
                turnInProgress = false;
                return;
            }
            addChatMessage('error', `Player ${player.toUpperCase()} keeps failing — skipping letter guess.`);
            errorCount[player] = 0;
            roundPhase = 'wordguess';
            scheduleNext();
            turnInProgress = false;
            return;
        }
    }

    if (roundPhase === 'wordguess') {
        const player = guesser;
        llmStatus[player] = 'thinking';
        updateStatusDots(llmStatus.a, llmStatus.b);
        const res = await callLLMWordGuess(player);

        if (!isRunning || isPaused || matchOver) { turnInProgress = false; return; }

        if (!res.error && res.word) {
            const guess = res.word.toLowerCase();
            llmStatus[player] = 'ready';
            if (res.comment) {
                addChatMessage(player, res.comment, `guess: ${guess}`);
                recordComment(player, res.comment);
            }
            if (guess === secretWord) {
                // reveal all for display
                for (let i = 0; i < secretWord.length; i++) wordMask[i] = secretWord[i];
                renderBoard();
                addChatMessage('system', `🎯 ${playerName(player)} guessed the word '${secretWord}'!`);
                endRound(player);
                turnInProgress = false;
                return;
            } else {
                // Wrong word guess is FREE — letters are the only thing that
                // costs attempts. No decrement, no death check.
                addChatMessage('system', `${playerName(player)} guessed '${guess}' — ❌ wrong (free, no attempt lost).`);
                renderBoard();
                roundPhase = 'letter';
                scheduleNext();
                turnInProgress = false;
                return;
            }
        } else {
            llmStatus[player] = 'ready';
            updateStatusDots(llmStatus.a, llmStatus.b);
            if (!res.error && !res.word) {
                // Model chose to pass (not confident yet) — no penalty, back to letters
                if (res.comment) {
                    addChatMessage(player, res.comment, 'pass');
                    recordComment(player, res.comment);
                }
                addChatMessage('system', `${playerName(player)} isn't confident yet — keeps guessing letters.`);
                renderBoard();
                roundPhase = 'letter';
                scheduleNext();
                turnInProgress = false;
                return;
            }
            errorCount[player] = (errorCount[player] || 0) + 1;
            if (errorCount[player] < config.maxRetries) {
                addChatMessage('error', `Player ${player.toUpperCase()} returned an invalid word guess — retrying (${errorCount[player]}/${config.maxRetries}).`);
                scheduleNext(1.5);
                turnInProgress = false;
                return;
            }
            addChatMessage('error', `Player ${player.toUpperCase()} keeps failing — skipping word guess.`);
            errorCount[player] = 0;
            // Skip is FREE — letter attempts are the only currency.
            renderBoard();
            roundPhase = 'letter';
            scheduleNext();
            turnInProgress = false;
            return;
        }
    }
}

function playerName(player) {
    return player.toUpperCase();
}

function scheduleNext(mult = 1) {
    if (isRunning && !isPaused && !matchOver) {
        llmTimeoutId = setTimeout(playRoundPhase, config.tickRate * mult);
    }
}

// --- Match control ---
export function startMatch() {
    config = readConfigFromDOM();
    if (!config.endpointA) { alert('Please enter an API endpoint for Player A.'); return; }
    if (!config.endpointB) { alert('Please enter an API endpoint for Player B.'); return; }

    secretWord = '';
    wordMask = [];
    revealed = [];
    wrong = [];
    attemptsLeft = 10;
    totalTokensBurned = 0;
    llmStatus = { a: 'ready', b: 'ready' };
    wordmaster = 'a';
    guesser = 'b';
    roundPhase = 'word';
    roundNumber = 1;
    matchOver = false;
    seriesScores = { a: 0, b: 0, draws: 0 };
    resetErrorCount();
    clearHistory();
    setPlayerModels(config.modelA, config.modelB);
    showMatchHeader('hangman', `${config.bestOf} rounds · round 1`);

    document.getElementById('setup-panel').style.display = 'none';
    document.getElementById('arena').style.display = 'flex';
    document.getElementById('pong-game-container').style.display = 'none';
    document.getElementById('ttt-game-container').style.display = 'none';
    document.getElementById('battleship-game-container').style.display = 'none';
    document.getElementById('connect4-game-container').style.display = 'none';
    document.getElementById('hangman-game-container').style.display = 'flex';

    document.getElementById('chat-log').innerHTML = '';
    updateTokenCounter(0);
    updateStatusDots('ready', 'ready');
    renderBoard();

    const evenNote = config.bestOf % 2 === 0 ? ' Even series — a tie is possible.' : '';
    addChatMessage('system', `Hangman series started! ${config.bestOf} rounds. ${config.modelA} vs ${config.modelB}. Roles swap each round.${evenNote} Let the token burning begin! 🔥`);

    isRunning = true;
    isPaused = false;
    playRoundPhase();
}

export function pauseMatch() {
    isPaused = true;
    if (llmTimeoutId) { clearTimeout(llmTimeoutId); llmTimeoutId = null; }
    addChatMessage('system', '⏸ Match paused.');
}

export function resumeMatch() {
    isPaused = false;
    addChatMessage('system', '▶ Match resumed.');
    if (isRunning && !matchOver) playRoundPhase();
}

export function resetMatch() {
    secretWord = '';
    wordMask = [];
    revealed = [];
    wrong = [];
    attemptsLeft = 10;
    wordmaster = 'a';
    guesser = 'b';
    roundPhase = 'word';
    roundNumber = 1;
    matchOver = false;
    seriesScores = { a: 0, b: 0, draws: 0 };
    resetErrorCount();
    clearHistory();
    renderBoard();
    document.getElementById('hm-match-status').textContent = `R1/${config.bestOf}`;
    addChatMessage('system', '↻ Match reset.');
    if (!isRunning) {
        isRunning = true;
        isPaused = false;
        playRoundPhase();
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