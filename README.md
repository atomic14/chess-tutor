# Claude Code Chess Tutor

**Learn chess with Claude as your coach.** Play on a real board against Stockfish, and Claude watches every move: it explains openings, points out hanging pieces and threats, flags your mistakes as they happen and tells you how to improve. It can talk you through the game out loud.

Chess Tutor is a local [MCP](https://modelcontextprotocol.io) server. It keeps the game state, runs the analysis and serves the board. Claude reads the position through tools, so it never has to track the board in its head.

![Chess Tutor: the board, coach panel, opening book and move list](docs/images/board.jpg)

## Features

- **A coach that's watching.** Make a move on the board and Claude sees it straight away, with Stockfish's review attached. It can coach you step by step (your move, then your opponent's), comment once per turn after your opponent replies, just name the best move after yours, speak up only for mistakes, or stay quiet until you ask. Comments are short, and when you play fast the coach waits for you to pause instead of talking about a position you've left.
- **Let me think first.** Turn this on under the cog and the coach stops hinting at your next move when nothing of yours is in danger. It still warns you about threats and explains mistakes.
- **Stops you after a mistake.** Make an inaccuracy or a blunder and your opponent waits, so the coach can explain what's wrong before it's punished. Then take the move back and find a better one, or carry on. If you take it back before the coach has finished, you still get the explanation, with a line showing why the move didn't work.
- **Quick warnings when you play fast.** The board itself stops a move that would throw a win away by stalemate, and tells you when there's a checkmate in one to find, without waiting for the coach.
- **A plan for the long game.** Once the opening settles, the coach suggests something to aim for over the next several moves, such as taking an open file or trading down to a won endgame. It stays beside the board, the coach's comments build on it, and it only changes when the position really has. Tell the coach a plan of your own and it can use that instead.
- **See what would happen.** The coach can attach lines to its comments: press the button and the moves play out on the board, without touching your game. After a mistake you can watch what it allows, or reveal a better move.
- **What if?** Try moves from any position, for either side. Stockfish gives its best answer, and every move you try is listed with its verdict and outcome, so you can compare your options. Using it tells the coach you weren't sure, so its next comment explains how to choose, and the position goes in your profile. The review after the game says how often your first idea was sound. If you're stuck, the best move is revealed a step at a time.
- **Hints that build up.** Press **Hint** for a nudge. Ask again, or miss it again, and the hint gets more specific until the coach shows you the answer.
- **Move review.** Every move you make is graded _book / best / good / inaccuracy / mistake / blunder_ using Lichess-style win-chance loss. The grade comes with the engine's best move and how much your move cost.
- **Hints when you hover.** Hover over a piece to see what attacks it (red) and what defends it (green), with a warning if it's hanging. Hover over anything else for a plain-English explanation: move grades, the evaluation bar, opening codes and every button.
- **Opening book.** About 3,900 named openings from the Lichess dataset. You see the opening's name, its main line ahead and the book moves you could play next. Hover over a book move for an arrow, or click it to play it.
- **An opponent at your level.** Ten strength levels, from "New player" to full-strength Stockfish. At the lower levels it makes the kinds of mistakes a beginner makes, so you can learn to punish them.
- **Rewind and retry.** Step back through the game, then click **Play from here** to try a different idea after a blunder.
- **Spoken coaching.** Claude's comments are read aloud by [Kokoro](https://github.com/hexgrad/kokoro), which runs locally on your machine. There are seven voices and an adjustable speed, and chess notation is read as words ("Nxe5+" becomes "knight takes e5, check").
- **Arrows and highlights.** Claude can draw on the board to show you plans and threats.
- **Move sounds and board themes.**

| Mistakes are caught and explained                                                                                                  | What attacks and defends each piece                                                | Settings                                        |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------- |
| ![A blunder flagged before the opponent replies, with the coach's hint and buttons to see what it allows](docs/images/blunder.jpg) | ![Hovering a piece shows its attackers and defenders](docs/images/piece-hints.jpg) | ![The settings panel](docs/images/settings.jpg) |

## Requirements

- **Node.js 22 or later**
- **Stockfish** (recommended). On macOS: `brew install stockfish`. On Debian or Ubuntu: `sudo apt install stockfish`. Without it, a weak built-in engine is used.
- **[Claude Code](https://claude.com/claude-code)**
- About 90 MB of disk space for the voice model, downloaded the first time speech is used

## Quick start

```sh
git clone https://github.com/atomic14/chess-tutor.git
cd chess-tutor
npm install
npm run build        # bundles the board UI into dist/board.html
claude --dangerously-load-development-channels server:chess-tutor
```

Then ask Claude to **"open the chess board"**. You'll get a link to the board on `127.0.0.1`. Open it in your browser and play.

The project's `.mcp.json` registers the server automatically when you start Claude Code in this folder. The `--dangerously-load-development-channels` flag turns on [channels](https://docs.anthropic.com/en/docs/claude-code), a research-preview feature. It lets the server push your moves into the Claude session, so you don't have to type "I moved" after every move.

## Using the board

| To…                                                        | Do this                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Move                                                       | Click a piece, then a highlighted square. Book moves can also be played from the chips in the Opening panel. |
| Ask a question                                             | Type in **Ask your coach anything…**                                                                         |
| Undo your last move                                        | **↶ Take back**                                                                                              |
| Look back through the game                                 | Click a move in the list, or use ◀ ▶, the arrow keys, Home and End                                           |
| Try again from an earlier position                         | While looking back, click **Play from here**                                                                 |
| Explore without playing                                    | **What if?**, then move pieces. **Try another move** to compare, **Back to game** (or Esc) to return         |
| Take over a line you're watching                           | Move any piece: it becomes a What if? from there                                                             |
| Get a hint                                                 | **Hint**, as often as you need                                                                               |
| Find the best move with some help                          | **What if?**, then **Give me a clue**: what to look for, then which piece, then the move itself              |
| Offer a draw or resign                                     | **⚑** next to **New game**. Your opponent turns a draw down early on, or when it stands better               |
| Play again                                                 | **Play again** when the game ends, or ask your coach for a new game                                          |
| Mute or replay the coach                                   | 🔊 in the Coach panel mutes the voice; ▶ on a message replays it                                             |
| Change strength, coaching, voice, speed, sounds or colours | ⚙ next to **New game**                                                                                       |

Making a move, taking back, rewinding or starting a new game stops the current message, so the coach never talks over the game.

When your opponent is waiting for the coach, a banner offers **↶ Take back** and **Continue ▶** (or press Space). In **Step by step** mode the game carries on by itself once the coach's comment about a good move has been read out; after a mistake it always waits for you.

## How it works

```
 browser board ──HTTP/SSE──┐                        ┌── Stockfish (UCI)
                           ├── chess-tutor server ──┼── opening book
 Claude Code ◄──MCP stdio──┘   (src/server.ts)      └── Kokoro TTS (child process)
     ▲  tools: get_state, analyse_position, check_threats, coach_say, ...
     └─ channel events: "student played Nxe5: BLUNDER ..."
```

Each move goes through `src/tutor.ts`. It reviews the student's move, picks the engine's reply (from the opening book first, then Stockfish), looks for hanging pieces and threats, works out the student's best options and the tempting moves that fail, and decides whether to wake the coach. Claude then replies through `coach_say`, which shows the message on the board, draws any arrows and reads the message aloud.

| Path                              | What's there                                                                                                                                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server.ts`                   | MCP tools, channel push and the token-gated localhost board server                                                                                                                                         |
| `src/game.ts`                     | Game state (chess.js), settings and the snapshot the board renders                                                                                                                                         |
| `src/tutor.ts`                    | Runs each move: review, engine reply, threats, and when to notify the coach                                                                                                                                |
| `src/engine.ts`, `src/levels.ts`  | Stockfish over UCI, and the 10 strength levels. Stockfish's own lowest setting (about 1320 Elo) is too strong for beginners, so the lower levels sample from its top moves with a bias towards weaker ones |
| `src/analysis.ts`                 | Move grading, hanging pieces and threats (null-move search)                                                                                                                                                |
| `src/strategy.ts`                 | The long game: king safety, development, pawn structure, open files and outposts, the plans that suit them, and what attacks and guards each piece                                                         |
| `src/lines.ts`                    | Lines the student can play through, and the results of exploring                                                                                                                                           |
| `src/warnings.ts`                 | Warnings the board gives at once: stalemate, and a checkmate to find                                                                                                                                       |
| `src/coaching.ts`                 | What the coach is told: its instructions, kept under Claude Code's length limit, and the rules sent with each event                                                                                        |
| `src/inbox.ts`                    | Keeps the coach on the latest position when the student moves quickly                                                                                                                                      |
| `src/openings.ts`                 | Opening book indexed by position, so transpositions are recognised                                                                                                                                         |
| `src/tts.ts`, `src/tts-worker.ts` | Speech. Synthesis runs in a child process, sentence by sentence, so speech starts about 0.6 s after a message arrives                                                                                      |
| `ui/board.html`, `ui/board.ts`    | The board, served to your browser by the server                                                                                                                                                            |
| `data/openings/`                  | The opening dataset                                                                                                                                                                                        |
| `test/`                           | Tests (`node:test`)                                                                                                                                                                                        |

## Development

```sh
npm run hooks       # once per clone: turns on the pre-commit hook
npm run check       # lint, typecheck, test and build: what CI runs
npm run format      # fix formatting and safe lint issues
npm test
npm run tts:check   # downloads the voice model now and times a sample (add --play to hear it)
npm run tts:latency # how soon each sentence of a message is ready
npm run coach:check -- --games 2  # does the coach help? see below
```

- **Linting and formatting** use [Biome](https://biomejs.dev).
- **The pre-commit hook** (`.githooks/pre-commit`) runs Biome on staged files, the typecheck and the tests.
- **Checking the coach:** `coach:check` has Claude, without any tools, play the student. It picks a move in each position with the coach's comment and without it, then compares how many were mistakes, and prints the comments that misled it. Give it `--games N`, or a JSON file with a list of FENs. It needs the `claude` command and counts towards your Claude usage, so it isn't part of `check`.
- **GitHub Actions** runs the full check on every push and pull request.
- **Install scripts are off** (`.npmrc`). `sharp`, an image library the speech package depends on but this project doesn't use, fails its install check on some macOS versions even though its prebuilt binary works.
- **Stockfish** is looked for at `$STOCKFISH_PATH`, then `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` and `/usr/games`.
- **The board server's port** is `CHESS_TUTOR_PORT`, 8787 by default. If that port is taken, a random free port is used.

## Security

The board server only listens on `127.0.0.1`. Every request must carry a random token that changes each time the server starts, and the Host and Origin headers are checked. Without this, any web page open on your machine could send fake moves, and those moves become prompts in your Claude session.

## Credits

- **Pieces:** the "cburnett" set by Colin M.L. Burnett, used under the BSD 3-clause licence (see [`ui/pieces/LICENSE`](ui/pieces/LICENSE)), via [lichess-org/lila](https://github.com/lichess-org/lila/tree/master/public/piece/cburnett)
- **Openings:** [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings) (CC0)
- **Engine:** [Stockfish](https://stockfishchess.org) (GPLv3, installed separately rather than bundled)
- **Voice:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0) via [kokoro-js](https://github.com/hexgrad/kokoro/tree/main/kokoro.js)
- **Chess logic:** [chess.js](https://github.com/jhlywa/chess.js)

## Support

If Chess Tutor is helping your chess, you can support more projects like it on [Patreon](https://www.patreon.com/atomic14). ♥

## Licence

[MIT](LICENSE) for the project's own code. The piece images and opening data keep their own licences (see [Credits](#credits)). Stockfish (GPLv3) isn't included: it's installed separately and run as its own program.
