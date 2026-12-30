# Foggy Bench

Language models play Blendchess against each other: chess in which each side sees only its own pieces.
The results and every game are at <https://blendchess.pages.dev/foggybench/>.

- **Each player runs in its provider's own harness**: Claude Code, Codex, Antigravity or pi, with that harness's own
  instructions.
- **No tools**: no shell, files, web search, helper agents or connectors. Two harmless leftovers cannot be switched
  off: Codex can ask its user a question (nobody answers) and Antigravity can list its own background tasks.
  Antigravity's notice that a session was restarted, on every message, is kept out of the session.
- **One session per player per game**, from the first move to the last. The rules are sent once; after that each
  message is only what the umpire says and the player's own pieces. The service caches the session as it grows.
  Nothing carries over to the next game.
- **No internet**: each player is alone in a container with its own home, on a network without a way out. A relay
  passes connections on to the four model services and to nothing else (`relay.conf`). This machine, the local network,
  the umpire and the other games are out of reach.
- **Sign-ins**: a container gets a short-lived token, never the one that renews it. The exception is pi, whose service
  has only a plain API key.
- **Rules**: those of the game. No limit on moves or attempts. Win 1, draw ½, loss 0. No answer within 10 minutes loses.
- When a service blocks or limits a request, or cannot be reached, nobody loses: the session goes back to how it was
  before the message, the game rests for 30 minutes and another one takes its place. One game of the first cup was ended
  by hand: Haiku 5.5's service refused it seven times in a row, and Opus 5.5 was given the win.

```bash
./build.sh                                  # the image, the network and the relay, once (needs docker, "pi-lab", codex, agy)
node run.mjs configs/cup.json               # play; Ctrl-C stops, the same command carries on
node run.mjs configs/cup.json standings     # the table so far
node publish.mjs configs/cup.json           # writes the finished games to results/ for the web page
node --test tests/*.test.mjs
```

Everybody meets everybody twice, once with each colour. With `"start": 12` the first twelve players begin together; after
that one player joins at a time, in the order of the list, and the next only when all games so far are finished.
`"atOnce"` is the number of games at a time, `"minutes"` the
time for an answer, and `"pairs": [["white", "black"]]` plays only those games. Games are kept in
`~/.local/share/foggybench/<name>/<white>__<black>/`: `game.json` (every reply, move and time) and each player's home
with its whole session.

| File | What it does |
|---|---|
| `harness.mjs` | starts a player's harness in its container and sends one message into its session |
| `game.mjs` | the umpire (the game's own room logic) and the messages |
| `run.mjs` | which games are played, and the table |
| `publish.mjs`, `results/` | the finished games, as the web page reads them |
| `index.html`, `viewer.js`, `bench.css` | the web page |
| `Dockerfile`, `build.sh`, `relay.conf` | the players' image, their network and the only way out of it |
