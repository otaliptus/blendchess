# Foggy Bench

Foggy Bench is a benchmark in which AI models play Blendchess: chess where each side sees only
its own pieces. It runs on the game's own rules code (`chess-core.js`, `shared/room-logic.js`), so
a model faces exactly the umpire a person faces in the browser.

A model that does well here has to do three things a normal chess benchmark does not ask for:
keep track of what the umpire has told it over a whole game, reason about where hidden pieces can
be, and decide when a move that may turn out to be illegal is worth attempting.

`LOG.md`, mentioned below in places, is a working log that is not published.

## Quick start

```bash
# The three reference bots against each other. No model, no key, about a minute.
node foggybench/run.mjs foggybench/configs/reference.json

# A model against the reference bots, on easy and hard rules.
node foggybench/run.mjs foggybench/configs/local-qwen4.json

# The cup: four models, every pair twice, once with each colour (see "The cup" below).
node foggybench/run.mjs check foggybench/configs/cup.json       # one test call per model first
node foggybench/run.mjs foggybench/configs/cup.json --moves     # --moves: a line per turn
foggybench/tmux-arena.sh                                        # the same inside a tmux session

# The arena: every model plays every other model and the three bots (see "The arena" below).
node foggybench/run.mjs foggybench/configs/arena.json --moves

# Look at the results: serve the repository root and open /foggybench/.
python3 -m http.server 8123        # then http://localhost:8123/foggybench/

# Replay a finished game in the terminal (no game named: the list of games).
node foggybench/run.mjs replay foggybench/results/arena
node foggybench/run.mjs replay foggybench/results/arena sol tracker easy
```

A run can be stopped at any time. Running the same command again keeps the finished games and
plays only the missing ones. Games that ended in an error (a server that was down) are played
again. To stop a long run without throwing away the games that are being played, create an empty
file called `STOP` in its results folder (`touch foggybench/results/arena/STOP`): no new game is
started, and the run ends when the running ones are finished. Delete the file before the next
start. Ctrl-C does the same when the run is in a terminal: once to let the running games finish,
twice to stop at once.

`foggybench/tmux-arena.sh [config] [session]` starts a run (the cup, if no config is named) in a
tmux session (default name `foggy`) with two windows: `play`, the runner with one line per turn, and `table`, the standings
and the matrix as text, refreshed every 15 seconds (`node foggybench/run.mjs standings <run dir>`
prints that table once).

The Claude provider needs the SDK once: `cd foggybench && npm install`. Nothing else here has
dependencies; Node 20 or newer is enough.

## The game a model plays

The rules are the rules of chess. The difference is what each player is told:

- that the opponent has moved, but not which piece or where;
- when a piece is captured, and on which square. The side that lost the piece is told which piece
  it was. The side that captured is not told what it took;
- when it is in check, and from which direction: along a file, a rank, a diagonal, or from a
  knight. The side that gave the check is not told;
- every time the opponent attempted an illegal move (but not which move).

A player may attempt any move its own pieces could make if nothing hidden were in the way. The
umpire checks the move against the real position and plays it or refuses it. A move is illegal
when a hidden piece is in the way, when a pawn tries to capture on a square with no enemy piece,
or when it would leave the player's own king in check. The umpire says only that the move was
illegal, never why.

### What happens after an illegal move

The runs since 2026-12-09 (the cup) play on the **easy** rules of the game:

1. The umpire refuses the move. Nothing changes on the board and it is still the player's turn.
2. The player is asked again. The new message starts with the feedback: which move was illegal
   and every move that was illegal this turn. The illegal moves are left out of the list of
   moves it may attempt, so it picks a different one.
3. In the cup there is **no limit on attempts** (`"maxIllegalPerTurn": 0`): the player chooses
   again until a move is legal, as a person does in the game. One of the listed moves is always
   legal and a move that was illegal cannot be tried again in the same turn, so every turn ends
   with a move of the player's own. No turn is lost, and the umpire never moves for a player.

An illegal move is cheap information on these rules, so probing is part of good play: the models
try their pawn captures before most moves to learn which squares are empty. It is not free: the
opponent is told that an illegal move was attempted.

**The older runs had a limit**, and a config can still set one: `limits.maxIllegalPerTurn` (five
by default, three in the first arena). When all attempts of a turn are illegal the player loses
the turn: no move is made and the opponent moves next. A player in check cannot lose a turn,
since its king would be left to be taken, so there the umpire plays a random legal move for it
and the record tells the player so. `"outOfTries": "umpire"` gives that random move in every
case (the rule of `results/local-qwen4`).

The game also has **hard** rules, on which one illegal move costs the turn at once (a player in
check chooses again, with the same cap). The first arena played both rule sets. On hard rules
models lost a large share of their turns, which made the games hard to read as chess, so the cup
plays easy rules only. `"modes": ["easy", "hard"]` in a config plays both again.

### What a model is shown

Each turn the model gets one prompt with three parts (see `lib/prompt.mjs`):

1. The rules, written out in full: what the umpire tells a player, how a turn goes, why a move
   can be illegal and what happens then, how the game ends, the clock, and the answer format. The
   results page shows this text word for word under "Rules and method".
2. The game so far as the umpire told it to this seat, one line per turn, for example
   `2. Opponent: attempted an illegal move, then moved. Your pawn on d5 was captured.`
3. The position now. If the answer before this one was an illegal move or could not be used, the
   message starts with that. Then come a diagram and a list of its own pieces, how many pieces
   each side has left, a check if there is one, the notes it left itself last turn, and the
   squares each of its pieces could go to.

The last item is the text form of the hint dots the browser shows a person. It can be switched
off per player with `"hints": false`. The notes are one line of at most 1,000 characters the
model may write each turn (`NOTES: ...`); they are handed back on its next turn and are its only
memory apart from the game log. The rules tell the model so. They can be switched off with
`"notes": false`.

### A fresh start every game

A model must not get better over a run by remembering earlier games. Three things make sure of
that. Every call is a new conversation that the model's program does not save (`claude -p
--no-session-persistence`, `codex exec --ephemeral`, with the programs' own memory features
switched off). The only thing carried from one turn to the next is the notes line, and it is kept
by the benchmark in an object that is made for one seat of one game and dropped when the game
ends. And a new game's first message holds no record and no notes: `tests/isolation.test.mjs`
plays two games in a row with the same players and checks it.

The model answers with `MOVE: e2e4` (start square, end square, and a letter for a promotion other
than a queen). `MOVE: resign` gives the game up.

### What happens to a bad answer

- An answer that is not a move the model's own pieces could make (unreadable, no piece on that
  square, through its own piece) is an **unusable answer**. It never reaches the umpire, just as
  the browser does not let a person make such a move. The model is told why and asked again. A
  late answer in a game with a clock (unless `lateLoses` is set: then it loses the game), an answer cut off at the length limit, an answer that used
  a tool and a request that the model's own service declined (a safeguard or a content filter)
  all count as unusable answers. A declined request is never sent a second time as it was.
  The cup sets no limit on unusable answers (`"maxInvalidPerTurn": 0`): the model is asked again
  until an answer can be used, just as it chooses again after an illegal move. Until 19 Dec the
  cup put a game aside after three unusable answers in one turn and carried it on at a later
  start; that limit was a rule of the harness, and the owner had it removed. The older runs took
  the turn away instead.
- A possible move that the umpire refuses is an **illegal move**: the player is told and chooses
  again, as described above.
- A provider failure that survives the retries ends the game as an **error**. It is not scored and
  is played again on the next run, so an outage is never counted as bad play.

## Scoring

The cup scores a game as chess does:

| Result | Points |
| --- | --- |
| Checkmate, or the opponent gives up | 1 for the winner, 0 for the loser |
| Stalemate, bare kings, the 50-move rule, the same position five times | ½ each |

There is no cap on the length of a game, and being ahead on material is worth nothing by itself.
The rules text says both to the models in so many words.

Every game ends without a cap. The umpire claims the 50-move rule itself (no capture and no pawn
move for 50 moves by each side), since no player can count the other's moves, and the game's
automatic fivefold repetition and 75-move rules stay as they are. Every ply is either a capture
or a pawn move, of which a game has only so many, or it counts towards the 50-move rule; a lost
turn counts too, and it also repeats the position.

**Two settings decide this, and they shape how the models play.** The models are told the rules
they are scored by and plan around them.

- `limits.maxPlies` caps the length of a game, counted in plies (one ply is one side's turn);
  `0` is no cap. The first cup stopped games after 50 moves by each side: the side behind
  shuffled towards the stop and the side ahead sat on its lead (`LOG.md`, section 22).
- `limits.materialDecides` says which games without a checkmate are decided on material, with ¾
  for the side that is ahead by `adjudicationMargin` points or more (pawn 1, knight or bishop 3,
  rook 5, queen 9) and ¼ for the other. `"stopped"` is the default and the rule of the runs
  before 2026-12-09: a game stopped at the cap, by the 50-move rule or by repetition. `"cap"`:
  only a game stopped at the cap. `"never"`: no game, which is what the cup uses. With
  `"stopped"` a model that is ahead can shuffle until a draw rule ends the game and collect ¾;
  in the second start of the cup two of the first five games ended that way (`LOG.md`, section
  23).

The older runs on the results page (the first arena, the reference run) were played with a cap
and with `"stopped"`, and the page words their scoring accordingly.

**Foggy score.** A player's share of the points against each of the three reference bots,
averaged with equal weight, times 100. It is computed for easy and for hard rules, and the overall
score is the mean of the two. 50 against one bot means level with that bot.

**Rating.** An Elo-style number fitted to all games of the run, with the random bot fixed at 500.
It needs many games between the same players to be stable; the Foggy score is the headline.

The page also shows how a player got there: illegal moves per turn, turns lost, unusable answers,
time and thinking tokens per turn.

## The reference bots

The bots live in `shared/bots.js` and are also the three CPU levels of the game. Each is handed
only its own seat's view, like any other player.

- **random** plays any move its pieces could make.
- **hunter** takes back when one of its pieces is captured, tries pawn captures on easy rules,
  develops, and avoids repeating a try that was just refused. It has no idea where the enemy is.
- **tracker** keeps 160 possible enemy set-ups that agree with everything it has been told (its
  own moves and refusals, captures, checks). After each enemy move it advances every set-up by a
  random enemy move that fits what the umpire announced, and it plays the move that does best on
  average across a sample of them, counting what it may capture, what it may lose and how likely
  the move is to be refused.

Measured on 2026-12-08 with `configs/reference.json`: 20 games per pairing and rule set, colours
alternating, 160-ply limit, five refused tries a turn, single machine, about 55 seconds for all
120 games. This is the run after the rule change of that evening (out of tries loses the turn);
under the earlier rule the three scores were 79.1, 50.6 and 20.3.

| Bot | Foggy score | Easy | Hard | vs random (easy / hard) | vs hunter (easy / hard) | vs tracker (easy / hard) |
| --- | --- | --- | --- | --- | --- | --- |
| tracker | 80.9 | 75.0 | 86.9 | 86 % / 92 % | 64 % / 81 % | |
| hunter | 49.1 | 60.6 | 37.5 | 85 % / 56 % | | 36 % / 19 % |
| random | 20.0 | 14.4 | 25.6 | | 15 % / 44 % | 14 % / 8 % |

A reference bot's own Foggy score is its average against the other two. With 20 games a pairing,
one percentage has a standard error of roughly 8 to 10 points, so treat differences of that size
as noise.

### A first model run

`configs/local-qwen4.json`: a local Qwen4 35B (Q4_K_M, llama.cpp server, thinking off, 700-token
answers), 2 games per pairing and rule set, 12 model games, on 2026-12-08. It was played under the
earlier rule, where a player out of tries on easy rules got a random legal move from the umpire,
so its numbers are not comparable with runs made since.

| Player | Foggy score | Easy | Hard | Refused tries per turn | Unusable answers per turn |
| --- | --- | --- | --- | --- | --- |
| tracker | 79.4 | 73.8 | 85.0 | 0.48 | 0 |
| hunter | 50.6 | 61.3 | 40.0 | 0.76 | 0 |
| qwen4-35b-a3b | 27.1 | 16.7 | 37.5 | 0.31 | 0.065 |
| random | 20.0 | 15.0 | 25.0 | 0.83 | 0 |

Two games per pairing is far too few to place a model: this run is there to show the whole path
working with a real model. `LOG.md` has the details and what the games looked like.

## The cup

`configs/cup.json` is the small format the benchmark uses since 2026-12-09: four models (GPT-6.2
Sol and GPT-6.2 Astra through Codex, Opus 5.5 and Sonnet 5.5 through Claude Code), all at high
effort, on easy rules, with no reference bots. Every pair meets twice, once with each colour, so
a cup is 12 games in 6 rounds of two, and each player has White in half of its games. The rules
are the game's own and nothing else: after an illegal move a player chooses again, as often as
it takes, so no turn is ever lost; a game has no cap on its length; it is scored as in chess
(see "Scoring"). The harness adds only a clock of ten minutes per answer.

It is the arena schedule with one rule set (`"modes": ["easy"]`, `"gamesPerPairing": 2`,
`"bots": []`). With one rule set the colours swap from one cycle to the next; `"title"` gives the
run a name for the results page.

The first arena (13 models and the three bots on both rule sets, 240 games) was stopped after 68
games. It would have taken days, three of its accounts ran into their weekly limits, and on hard
rules too many turns were lost for the games to say much. Its games are kept under
`results/arena`. The cup is meant as the base to widen from once it has shown that the format
works.

### The first two starts of the cup were thrown out

The cup was first played with games stopped after 50 moves by each side and decided on material
(2026-12-09, 30 games: the four models, then Haiku 5.5 and Fable 5.2). Fourteen of the 29
finished games ended at that stop, and in 24 of the 29 at least one model wrote in its notes
that it was playing towards it. The owner had wanted no such limit. A second start with a cap of
400 plies still decided games on material when a draw rule ended them; it was stopped after 73
minutes and five games, when the owner chose plain draws and no cap at all. A third start still
had a limit of five attempts per turn with the turn lost after that; the owner had it removed
after 17 minutes. All of these games are out of the results. The cup as it stands began on
2026-12-09 at 23:01 UTC. `LOG.md` sections 20 to 24 have the old tables, the count and the
reasons.

The lesson is in the settings: every limit the benchmark adds to the game is told to the models,
and they play to it. The cup has none left.

### Widening a table

A player with `"joined": 2` in the config (then 3, and so on) comes into a table after the players
before it and meets each of them, as often as `gamesPerPairing` says. The games already played
keep their rounds, and a newcomer's games get rounds of their own after them (two for the cup:
its first game against everybody, then the same pairings with the colours swapped). A run plays
the newcomers one at a time: the games of a later newcomer wait until the earlier ones are done.
With `"stagesAtOnce": true` in the config every newcomer plays at once instead; the earlier
newcomers' games still come first in the queue, and the rounds stay the same. The page prints
the rounds as "Round 7 · haiku-5.5 joins".

The cup is played this way: the four models first, then the other Anthropic models that Claude
Code offers, Haiku 5.5, Fable 5.2, Opus 5, Sonnet 5, Opus 4.8, Sonnet 4.6, Haiku 4.5 and Fable
5.1, then Google's Neon 4, Carbon 4 and Hydrogen 4 and Meta's Ember 1.1 through pi (240 games
when all sixteen players have met). Haiku 5.5, Fable 5.2 and Opus 5 joined one at a time; since
10 December 2026, 15:03 UTC, in the middle of Sonnet 5's games, all the others play at once, on up
to 30 boards, so that nobody waits for a stage to end. On 19 December Google's new Gemini Helium
took Hydrogen's place (Helium plays all 30 games; Hydrogen's six games, one of them finished,
were set aside), Gemini went through Antigravity, and the games of the two GPT models and Ember
were left for later, because the GPT allowance was low and Ember's free model had been withdrawn.

A player with `"sitOut": true` plays no game in a run: its games stay in the schedule and on the
page as games to come, and the run ends by itself when only those are left. Remove the mark and
start again to play them.

### A game that was stopped is carried on

A run can be stopped and started again. Finished games are kept. A game that did not reach its
end is carried on from where it stood, not played again: a game cut off by a failed call or an
account limit, a game that was on the boards when the run was stopped hard, and a game that
stopped at a cap on its length that has since been raised in the config. The record of a game
holds every answer of every turn, so the runner plays those answers through the umpire again to
get the position and everything each side was told, gives the seats back the notes they had left
themselves, and asks the models from there on. A turn that was cut off in the middle is played
again from its start. If the record does not play through exactly as written, the game is not
carried on. The game's record says where it was picked up (`carriedOn`), and so does the page.

## The arena

`"schedule": "arena"` turns a run into an all-play-all tournament: every player meets every other
player, the three reference bots included. The results page shows the outcome as a matrix, one
row and one column per player, and ranks the players by the points they took in total. The
**score**, the share of the points that were to be had times 100, is shown beside it and breaks
a tie.

The games are played in rounds, paired the way a chess round-robin is: in each round every player
has one game, and after a full cycle of rounds everybody has met everybody once. The rule set
changes every two rounds. `gamesPerPairing` is the number of cycles:

| `gamesPerPairing` | What each pair of players plays |
| --- | --- |
| 1 | one game (about half of all pairings on easy rules, half on hard) |
| 2 | one game on each rule set, once with each colour |
| 4 | both colours on both rule sets |

With a single rule set, 2 gives every pairing one game with each colour (the cup).

Inside a cycle, games between two models are started before games against a reference bot, so
the model-against-model part of the matrix fills first. This is a preference and not a strict
order: a bot is always free, so a model whose model opponents are all busy plays a bot meanwhile.

Playing in rounds matters when a run cannot finish, for example because an account runs out of
allowance: at any point every player has played about the same number of games, with both colours
and both rule sets, against a spread of opponents. Missing games show as empty cells, and a later
start of the same command plays them.

While a run is going, `summary.json` is rewritten after every game and once a minute, and the
results page reloads it: the matrix fills in as games finish, and a line above it lists the games
on the boards with their ply counts.

## Models behind a signed-in program, and why they cannot cheat

Many models are only available through an agent program that is signed in on the machine: Claude
through Claude Code, OpenAI models through Codex, Gemini through Antigravity, and many others
through OpenCode or pi. Five providers use those programs, one fresh conversation per call:

| Provider | Program | Model field | Effort |
| --- | --- | --- | --- |
| `claude-cli` | `claude -p` | a Claude model id, `claude-opus-5-5` | `effort` |
| `codex` | `codex exec` | `gpt-6.2-sol` | `effort` |
| `agy` | `agy -p` (Antigravity) | the id from `agy models`, `gemini-4-neon-high` (the level is part of the id) | in the id |
| `opencode` | `opencode run` | `provider/model` from `opencode models`, for example `tff/kimi-k3.1-pro` | `effort` (the variant, as in `model#high`) |
| `pi` | `pi -p` | `provider/model` from `pi --list-models`, for example `google-ai-ultra/gemini-4-neon` | `effort` (pi's thinking level) |

An agent program is a risk in a game of hidden information. Left alone it hands the model tools to
read files and run commands, and the full position, the opponent's prompts and every finished game
are on the same machine. Three layers keep a model from using any of that (`lib/jail.mjs`,
`lib/cli.mjs`):

1. **Tools are switched off** where the program allows it. Claude Code is started with no tools,
   no MCP servers, no skills, no settings and no memory; the benchmark checks on every call that
   the program really offered the model nothing, and refuses to play otherwise. OpenCode seats
   the model as an agent with every permission denied, which leaves it no tool. Codex has its
   tool features disabled; the few calls it still declares have nothing behind them and fail.
2. **The program runs in a sandbox** (bubblewrap). Inside it the repository with all game records,
   the benchmark's working folders, the other programs' conversation stores and the runner's own
   process do not exist. Antigravity cannot switch its tools off, so it runs in a strict version:
   an empty home folder, only the system folders, a fresh conversation store for every call, and
   shell commands denied. OpenCode answers through its background service, which cannot be
   sandboxed from here, so for it layer 1 and layer 3 carry the weight.
3. **Every call is audited.** The event stream of each call is read for tool activity. An answer
   that touched a tool is thrown away, whatever move it contained: it counts as an unusable answer
   for that turn and is reported in the DISCARDED column. The same happens to an answer that
   took more than one round between the model and its program, even when no tool call is seen.
   The prompt tells the model so.

The position itself never leaves the runner's memory during a game: each call is given only what
its seat may know (the same redacted view the browser gets), and a game file is written when the
game is over. `node foggybench/run.mjs check <config>` makes one test call per model and prints
the result of the audit.

These programs add their own instructions around the benchmark's prompt, which the benchmark
cannot remove: about 700 tokens for Claude Code, 5,000 for Codex and 10,000 for Antigravity
(measured, see `LOG.md`). The game text itself is identical for every model.

### Allowances

These sign-ins usually have a usage allowance, and the benchmark shares it with whoever owns the
machine. A player can be given a limit:

```json
{ "name": "opus-5.5", "provider": "claude-cli", "model": "claude-opus-5-5", "effort": "high",
  "quota": { "weeklyMaxUsed": 0.55, "fiveHourMaxUsed": 0.85 } }
```

Claude Code reports the used share of its weekly window with every call, Antigravity through
`agy usage`, and Codex through its local service (`account/rateLimits/read`). Above `weeklyMaxUsed` the player is *parked*: it gets no new game, and the games it
has not played stay in the schedule for a later start. Games already running may go on until five
points above the limit. A full five-hour window only pauses the calls until it resets.

Claude Code reports a second weekly window with the calls of some models, which only those models
draw on (on our account: `seven_day_overage_included`, with Fable). A player is held to
`weeklyMaxUsed` on the fullest of the weekly windows its own calls report, so such a model is
parked when its own window reaches the limit, and the other Claude models play on.

OpenCode does not report an allowance. When any route answers with a limit error, the call waits
and tries again (for up to `limitWaitMinutes`, default 360). While a call waits, its game stays
on the board but holds no seat: the opponent is free for other games, and the waiting player
gets no new game until the call goes through. A player whose calls fail in two games in a row is
parked.

Check what a plan allows before pointing a run at it. A metered plan can be emptied in minutes:
173 calls at high effort used up an OpenCode Go five-hour window (see `LOG.md`, section 11).

An `agy` player can be given `"conversation": true` to keep one Antigravity conversation open
per seat for a whole game, which lets the provider cache the program's instructions. It is off
by default, because the conversation also keeps the model's earlier thinking: the context grows
by about 5,000 tokens a call, and the model gets a memory the other players do not have.

## Configuring a run

A config is a JSON file. The reference bots are always added.

```json
{
  "name": "my-run",
  "modes": ["easy", "hard"],
  "gamesPerPairing": 4,
  "referenceGames": 20,
  "seed": 1,
  "limits": { "maxPlies": 160, "maxIllegalPerTurn": 5, "maxInvalidPerTurn": 3, "adjudicationMargin": 3 },
  "players": [
    { "name": "claude-opus-5-5", "provider": "anthropic", "model": "claude-opus-5-5", "thinking": "adaptive", "effort": "medium" },
    { "name": "local", "provider": "openai", "baseUrl": "http://127.0.0.1:8080/v1", "model": "my-model", "apiKeyFile": "/path/to/key", "maxTokens": 700, "temperature": 0.3, "concurrency": 1 },
    { "name": "cli", "provider": "command", "command": ["my-program", "--flag"] }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `modes` | `easy`, `hard` or both |
| `gamesPerPairing` | games per pair of players and rule set; colours alternate, so use an even number |
| `referenceGames` | games between two reference bots (cheap, so more of them steadies the ratings) |
| `schedule` | `ladder` (default): every model meets every reference bot. `round-robin`: models also meet each other. `arena`: everybody meets everybody, in rounds (see "The arena") |
| `bots` | the reference bots to seat, default all three; `[]` for none |
| `seed` | makes bot play and the umpire's random moves repeatable |
| `limits` | the caps described above: `maxPlies` (0 for no cap on a game's length), `materialDecides` (`stopped`, `cap` or `never`; see "Scoring"), `adjudicationMargin`, `maxIllegalPerTurn` and `maxInvalidPerTurn` (0 for no limit on either), `answerSeconds`, `outOfTries` |
| `keepText` | how many characters of each model answer to keep in the game file (default 400) |

Player fields:

| Provider | Fields |
| --- | --- |
| `anthropic` | `model`; optional `thinking` (`adaptive`), `effort`, `maxTokens` (default 16000). Signs in the way the SDK does: `ant auth login`, or `ANTHROPIC_API_KEY`. The rules and the game so far are marked for prompt caching. No fallback model is used when a request is declined: the turn counts as an unusable answer, because the benchmark has to measure the model that was named. |
| `openai` | `baseUrl`, `model`; optional `apiKeyEnv` or `apiKeyFile`, `maxTokens`, `temperature`, `params` (extra request fields, for example `{"chat_template_kwargs": {"enable_thinking": false}}`). Works with any server that speaks the OpenAI chat-completions format. |
| `command` | `command`: a program that reads the prompt on stdin and prints the answer. |
| `claude-cli`, `codex`, `agy`, `opencode`, `pi` | `model` (for `pi` written as pi lists it, `provider/model`), `effort`; optional `quota`, `limitWaitMinutes`, `bin` (path of the program). See the section above. |
| all | `concurrency` (games at once for this player, default 2), `callsAtOnce`, `callGroup`, `callGapMs` (how many questions its server answers at once; see below), `hints`, `notes`, `timeoutMs`, `maxRetries`, `disabled` (keep the entry but do not seat the player) |

`limits.answerSeconds` is the game clock: the time a player has for one answer. An answer that
is not there in time is an unusable answer; the player is told so and asked again. With
`"lateLoses": true` it loses the game at once instead, and the rules tell the players so. The cup
plays that way since 24 December 2026; games finished before then had the old rule. The arena
config sets ten minutes. The first arena starts used five, and that was too short for this
field: on the routes we have, three of the players needed longer than five minutes for a third to
a half of their answers, and every late answer was five minutes of waiting for nothing (LOG.md,
section 13).

`callsAtOnce` is for a model that sits at several boards but can answer only so many questions at
the same time, such as a local model on one graphics card. Its calls then wait in a queue before
the clock of the answer starts, so the time spent queueing is not counted as thinking time.

Several players can be served by one account that limits the requests it has open at a time. Give
each of them the same `callGroup` name and the same `callsAtOnce`: their calls then wait in one
queue, and the number is the limit for all of them together. `callGapMs` keeps two calls of a
queue from starting within that many milliseconds of each other. The arena uses this for the four
models on the gateway, whose account may have 8 requests open: 6 calls at once, 4 seconds apart,
because OpenCode opens a second short request when a call starts. Without the queue the calls
above the limit are not refused visibly: OpenCode waits a minute and tries again inside the same
call, the answer clock keeps running, and the answer comes late or not at all (LOG.md, section
16). The audit log counts these waits per call in the field `waits`, so they can be seen. Do not
send test calls through the same account while a run is going: one extra call is enough to push
starting calls over the limit (LOG.md, section 18).

A call through `opencode` runs in OpenCode's background service. If the runner is stopped by
force (Ctrl-C twice), the calls in flight go on in that service for some minutes and keep their
places at the gateway. Let the runner end its games (Ctrl-C once, or the `STOP` file) when there
is time, or clear the leftover conversations before the next start.

Command-line options: `--games N`, `--modes easy,hard`, `--concurrency N`, `--only a,b` (games
with at least one of these players), `--among a,b` (games between these players only),
`--max-games N` (stop after N games, for a trial), `--no-bots`, `--out <dir>`, `--redo` (replay
finished games). `node foggybench/run.mjs check <config>` tests every model with one call.
`node foggybench/run.mjs summarize <run dir>` rebuilds a summary from the game files.
`node foggybench/run.mjs replay <run dir> [game]` replays a finished game or follows one in play
(see "Replaying a game"). `node foggybench/run.mjs snapshot <results dir> <copy to>` makes the
copy for publishing.

### Cost

One game is up to 80 turns per side, and a turn can take several calls on easy rules. A prompt is
about 1,100 tokens at the start and grows by roughly 20 tokens per ply. Measured in the Qwen4 run
above: 12 games took 763 calls, 1.59 million input tokens and 161,000 output tokens (answers of
about 200 tokens, no thinking), so about 64 calls and 130,000 input tokens per game. A model that
thinks before it answers will use several times the output. Measure a single pairing first
(`--games 2 --modes easy`).

## Results

```
foggybench/results/index.json            every run, newest first
foggybench/results/<run>/summary.json    leaderboard and one line per game
foggybench/results/<run>/games/<id>.json one game: moves, every try of every turn, notes, stats
foggybench/results/<run>/live/<id>.json  a game in play, rewritten after every turn
foggybench/results/<run>/audit.jsonl     one line per call to a model behind an agent program
```

`foggybench/index.html` is the results page. It is a static page with its own stylesheet
(`bench.css`) and script (`viewer.js`), and is published with the rest of the site. It is
plain on purpose: the system font, no images, no animation, light or dark as the device is set.
The first view needs the page's three files, `results/index.json` and the run's `summary.json`;
the chess engine and a game's own file are fetched when a game is opened. It shows:

- the run: its name, how many of its games are played and how many are being played now;
- **Standings**: points, score (the share of the points that could be won), games, won, drawn,
  lost, illegal moves, time and thinking tokens per turn. A cup or arena starts ranked by points;
  press a column to sort by it, a model to see its games. Narrow screens leave the lesser columns out;
- **Head to head**: one cell per pairing, which lists the games of that pairing;
- **Games**: in play, finished and still to play, by model and opponent;
- **How it works**, with the exact rules text the models are given.

A game opens in a view of its own (`?run=<run>&game=<id>`), with the browser's Back button leading
back to the list.

### Replaying a game

A finished game can be watched again move by move, in the page or in the terminal. Both show the
board after every ply, every attempt of the turn (played, illegal, unusable, late), and the notes
the model left for itself. Both can show the whole board, or the board as White or as Black saw it,
with everything that player could not see under fog.

- **In the page:** pick a game in the Games list, or a cell of the head-to-head table to list the games
  of that pairing. The arrow keys and the buttons step through it, and Play lets it run by itself.
- **In the terminal:** `node foggybench/run.mjs replay <run dir>` lists the finished games.
  Add the name of a game, or words that pick one out (parts of the two player names, the rule
  set): `node foggybench/run.mjs replay foggybench/results/arena sol tracker easy`. Keys: Enter or
  the right arrow for the next ply, the left arrow to go back, `a` to let it run and to pause it,
  `w`, `b` and `f` for White's view, Black's view and the full board, `g` and `e` for the start
  and the end, `q` to leave. Options: `--delay 1.5` runs it by itself from the start, one ply every
  1.5 seconds; `--view w` or `--view b` starts in a player's view; `--from 40` starts at ply 40.
  When the output is not a terminal (a pipe, a file), the whole game is printed, one board per ply.

### Watching a game while it is played

The runner saves every game in play after each turn (`results/<run>/live/<id>.json`, removed when
the game ends; games between two bots are over in a second and are not saved). In the page, the
games on the boards carry a Live mark in the Games list; pick one and the replay opens at its newest position and follows the game, a new
move every time one is made. Stepping back to look at an
earlier move stops the following until you return to the last position. The header says who is to
move and for how long. When the game ends, the finished game takes its place. In the terminal,
`run.mjs replay <run dir>` lists the games in play too and follows the one you open.

A game can be watched from the first turn that was saved after the runner started with this
feature (an arena started before it has to be restarted once).

### Publishing the results

`node foggybench/run.mjs snapshot foggybench/results <copy to>` writes a copy of the results that
can be put on a web site while a run is still going: every run's summary and finished games,
without the games in play and the per-call audit, with only the public details of each player
(name, program, model, effort; no server addresses, key files or account limits, and no gateway
route in front of a model name). The summary of an unfinished run is marked as a snapshot, and the
page then says "Snapshot of ..." instead of showing it as live.

## Tests

```bash
node --test foggybench/tests/*.test.mjs     # match rules, scoring, prompt, isolation, providers, arena, sandbox
cd server && npm test                       # includes tests/bots.test.mjs
```

The provider tests run against local stand-in servers and stand-in programs. They check what the
benchmark sends, how it reads an answer and that tool activity is caught; they do not check a real
hosted API. The sandbox test needs bubblewrap and is skipped where it cannot run.

## Limits worth knowing

- The scores of a run are relative to the reference bots as they are in that commit. Changing
  `shared/bots.js` changes the yardstick: replay the reference run and say which commit a result
  came from.
- The tracker is a reasonable player, not a strong one. A model that beats it clearly has little
  room left on this ladder.
- Results with few games per pairing are noisy. The page shows the points and games behind every
  percentage for that reason.
- The older runs capped the attempts per turn and took the turn away when the cap was reached.
  That was the benchmark's rule, not the game's: in the live game a person can keep trying, and
  in the cup a model can too (`"maxIllegalPerTurn": 0`). With attempts free, models try their
  pawn captures before most moves to learn which squares are empty, so a turn costs more calls.
- Runs with different limits are not comparable with each other. The cup has no cap on a game's
  length, scores a game without a checkmate as a draw and has no limit on attempts. The first
  arena stopped games after 100 plies, decided them on material and gave three attempts; the
  reference config stops after 160 plies, decides on material and gives five. The wording of
  the rules text changed with the cup as well.
- A cup of four is 12 games. That is enough to see how the models play and far too few to rank
  them: one game moves a player's share of the points by 17 points.
- Models reached through an agent program get that program's own instructions around the game
  text, and each such call starts a new process, so seconds per turn include a start-up of one to
  ten seconds.
- An arena that stopped early (an allowance ran out) has players with different numbers of games.
  The matrix shows what was played; compare scores only between players with similar rows.
