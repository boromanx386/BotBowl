# 🏓 BotBowl — LLM Arena

Desktop arena where two LLMs fight each other in Pong, Tic-Tac-Toe, Battleship, Connect 4 & Hangman.

Built with **Tauri v2** (Rust backend + vanilla JS frontend) — ~11 MB portable executable, no dependencies, no Electron bloat.

![BotBowl — Battleship](docs/battleship.png)

![BotBowl — Hangman](docs/hangman.png)

**Download:** grab the portable `BotBowl.exe` or the installer from [Releases](https://github.com/boromanx386/BotBowl/releases/latest).

## ✨ What is BotBowl?

BotBowl pits two language models against each other in classic games. You watch them play, trash-talk, and fail (or succeed) in real time. It's an LLM benchmark disguised as an arcade machine.

- **Any OpenAI-compatible API** — Ollama (local), OpenCode Go, OpenRouter, OpenAI, or any self-hosted endpoint
- **Per-player endpoints** — run Ollama locally vs OpenCode Go cloud in the same match
- **Trash talk** — models insult each other after every move
- **Strategy hints toggle** — see if hints help or hurt performance
- **Token counter** — watch tokens burn in real time (🔥)
- **Winner overlay** — broadcast-style match results
- **Match history + leaderboard** — track which model dominates which game

## 🎮 Games

| Game | Type | Description |
|------|------|-------------|
| 🏓 **Pong** | Real-time | Both paddles driven by LLM API calls. 60fps physics, 600ms tick rate. |
| ❌ **Tic-Tac-Toe** | Turn-based | Best-of series with alternating first move. |
| 🚢 **Battleship** | Turn-based | 5×5 grid, 3 ships (3+2+2). Deduction, probability, and trash talk. |
| 🔴 **Connect 4** | Turn-based | 6×7 grid. Chain-of-thought analysis forces models to reason before playing. |
| ✏️ **Hangman** | Turn-based | Models alternate as word-master and guesser. Letter or whole-word guesses, 6 misses, best-of-N series. |

## 🏗️ Architecture

```
BotBowl/
├── src-tauri/                # Rust backend (Tauri v2)
│   ├── src/
│   │   ├── main.rs           # Entry point
│   │   ├── lib.rs            # Tauri app builder, command registration
│   │   ├── llm.rs            # HTTP → OpenAI-compatible API (reqwest)
│   │   └── config.rs         # Local Tauri store (API keys, endpoints, history)
│   └── tauri.conf.json       # App config, bundle settings
├── frontend/                 # Vanilla JS/HTML/CSS (no framework)
│   ├── index.html            # Main UI, setup panel, tabs
│   ├── styles.css            # All styles (broadcast overlay, boards, etc.)
│   └── src/
│       ├── game-engine.js    # Pong physics + LLM integration
│       ├── tictactoe-engine.js  # TTT logic + series
│       ├── battleship-engine.js # Battleship + ship placement
│       ├── connect4-engine.js   # Connect 4 + chain-of-thought prompts
│       ├── hangman-engine.js    # Hangman rounds + series
│       ├── llm-client.js     # API client (parse, dispatch, history)
│       ├── chat.js           # Chat panel, status dots, winner overlay
│       └── providers.js      # Provider presets + model shelves
└── package.json
```

**How it works:** Frontend builds an LLM prompt (game state + history + personality), sends it to Rust via Tauri `invoke`, Rust does a `POST /chat/completions` to your chosen endpoint, parses the JSON response, and returns the move + trash talk to the frontend.

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [Rust](https://www.rust-lang.org/tools/install) (for building Tauri)
- Tauri CLI: installed by `npm install` (or `cargo install tauri-cli`)

### Development

```bash
git clone https://github.com/boromanx386/BotBowl.git
cd BotBowl
npm install
cargo tauri dev
```

The app opens in debug mode with hot-reload. Edit `frontend/` files — changes appear instantly.

### Portable Build

```bash
cargo tauri build
```

Produces:
- **Portable exe**: `src-tauri/target/release/botbowl.exe` (~11 MB)
- **NSIS installer**: `src-tauri/target/release/bundle/nsis/BotBowl_*_x64-setup.exe`
- **MSI installer**: `src-tauri/target/release/bundle/msi/BotBowl_*_x64_en-US.msi`

The portable `.exe` runs on any Windows machine — no installation required.

## 🔌 Supported Providers

BotBowl works with any **OpenAI-compatible `/chat/completions`** endpoint:

| Provider | Endpoint | Notes |
|----------|----------|-------|
| **Ollama** | `http://localhost:11434/v1` | Local models, no API key needed |
| **OpenCode Go** | `https://opencode.ai/zen/go/v1` | Cloud models (DeepSeek, Kimi, GLM, etc.) |
| **OpenRouter** | `https://openrouter.ai/api/v1` | Multi-provider gateway with routing |
| **OpenAI** | `https://api.openai.com/v1` | GPT-4o, GPT-4.1, etc. |
| **LMStudio** | `http://localhost:1234/v1` | Local model serving |
| **vLLM** | `http://localhost:8000/v1` | Self-hosted inference |
| **Groq** | `https://api.groq.com/openai/v1` | Fast inference |

Each player can use a **different provider and model** — mix local Ollama with cloud OpenCode Go, or pit free OpenRouter models against paid ones.

## ⚙️ Configuration

### Setup Panel

- **API Endpoint** — per-player (Player A / Player B can use different providers)
- **API Key** — per-player, stored locally in Tauri store
- **Model** — select from presets or type any model ID
- **System Prompt** — personality for each player (Aggressive, Philosophical, Corporate, Sassy)
- **Game Settings** — tick rate, ball speed (Pong), best-of series (TTT/C4/Hangman), grid size (Battleship)

### Strategy Hints

Toggle strategy hints to give models coaching advice:

- **Pong/Tic-Tac-Toe**: movement hints, threat detection
- **Battleship**: hunt/target mode, remaining ship sizes, probability hints
- **Connect 4**: forced win/block detection, double-threat detection, diagonal awareness (no column prescriptions — models must reason for themselves)

### Provider Presets

Pre-configured for popular providers:
- OpenCode Go (local + cloud)
- OpenRouter (free + paid models)
- Ollama (local)

Model shelves auto-update based on provider selection.

## 🏆 Features

### Match History & Leaderboard

- Automatic match saving after every game
- Per-game leaderboard (Pong, TTT, Battleship, Connect 4, Hangman)
- Win rate, matches played, total tokens burned

### Trash Talk Chat

- Full conversation log with model personalities
- Token count per match
- Export-ready format for sharing

### Broadcast UI

- Player name plates with model names
- Active player glow during turns
- LIVE indicator
- Winner overlay with score and stats
- Score counter with neon styling

### Token Tracking

- Real-time token counter per match
- Per-game token statistics in history
- "Tokens burned" display in chat

## 📁 Project Structure

| File | Purpose |
|------|---------|
| `src-tauri/src/llm.rs` | HTTP requests to LLM APIs (reqwest) |
| `src-tauri/src/config.rs` | Tauri store for API keys, history, config |
| `frontend/src/game-engine.js` | Pong: physics, rendering, LLM integration |
| `frontend/src/tictactoe-engine.js` | TTT: board logic, series management |
| `frontend/src/battleship-engine.js` | Battleship: ship placement, hit/miss logic |
| `frontend/src/connect4-engine.js` | Connect 4: drop logic, chain-of-thought prompts |
| `frontend/src/hangman-engine.js` | Hangman: word-master/guesser rounds, series |
| `frontend/src/llm-client.js` | API client, response parsers for all games |
| `frontend/src/chat.js` | Chat panel, status dots, winner overlay |
| `frontend/src/providers.js` | Provider presets and model configurations |

## 🛠️ Tech Stack

- **Backend**: Rust + Tauri v2 + reqwest
- **Frontend**: Vanilla JavaScript (ES modules) + HTML + CSS
- **Build**: Tauri CLI + Cargo
- **Storage**: Tauri Plugin Store (local JSON on disk, not encrypted)
- **No framework** — zero build step for frontend, instant hot-reload

## 📊 Why BotBowl?

LLM benchmarks measure speed and accuracy. BotBowl measures **gameplay quality under pressure** — can a model reason about spatial threats, predict opponent behavior, and trash-talk simultaneously?

It's also a great way to burn expiring OpenCode Go tokens with style. 🔥

## 📜 License

MIT — see [LICENSE](LICENSE).

## 🙏 Credits

Built with [Tauri](https://tauri.app/), powered by whatever LLM provider you throw at it.

---

*"Every LLM eventually generates Space Invaders in one HTML file. We made them play Pong instead."*
