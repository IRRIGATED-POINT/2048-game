# 2048 Game

Sumshift is a browser game about sliding and merging tiles to reach 2048. Play a regular game, try a move suggested by one of five algorithms, or play the Daily Challenge on the same starting board as everyone else. The challenge page also shows how the algorithms scored on the day's seeds.

## Run locally

Use Python 3.10 or later to run the web server. To generate the Daily Challenge simulation results, make Node.js available as `node` on your `PATH`. The game uses plain HTML, CSS, and JavaScript, and the server uses Python's standard library and SQLite.

```sh
git clone https://github.com/IRRIGATED-POINT/2048-game.git
cd 2048-game
python server.py
```

The server listens on the local loopback interface at port 8000 by default. Press `Ctrl+C` in the server terminal to stop it. [Open the local game](http://127.0.0.1:8000/)

You can also open `index.html` directly for guest play. Use the server address to access accounts, the leaderboard, and the Daily Challenge.

| Option | Purpose |
| --- | --- |
| `--port 8001` | Serve the game on a different local port. |
| `--db example.sqlite3` | Use a different SQLite file. The default is `instance/sumshift.sqlite3`. |
| `--node "/path/to/node"` | Point the Daily Challenge worker at a specific Node.js executable. Use the full path to `node.exe` on Windows. |

## Play a round

Choose **Board size** to play on a 3×3, 4×4, or 5×5 grid in Classic, Obstacle, or 90-second mode. Each combination of mode and size keeps its own board, high score, and stats, so you can switch sizes and resume. Puzzle and Daily Challenge use fixed 4×4 boards.

New Classic, Obstacle, and 90-second boards start with two tiles. A move slides every tile in one direction. When two matching tiles meet, they merge. Each tile can merge once per move, and each merge adds the new tile's value to your score. After a move changes the board, an empty square receives a new tile. It is a 2 with 90% probability and a 4 otherwise.

When you reach 2048, choose **Keep playing** to go for a higher score. The round ends when the board has no legal moves. You can undo one move per round. Undo restores the earlier board and score, while your best score and spent strategy moves stay recorded.

**Merge streak** counts consecutive moves that merge at least one pair of tiles. A valid slide with no merge resets it. A blocked move leaves it alone. Undo restores the previous streak, and the best streak already earned in that round stays recorded. The results screen shows that round's best streak.

Choose **Replay** on the results screen to step through the round, including Undo, or jump to where the largest tile was created. The browser saves the replay for the current round. If you resume a game without its replay history, the recording starts from the saved board.

Arrow keys and WASD both work by default, and you can swipe on the board. Under **Settings → Movement keys**, you can choose either preset, keep both, or choose **Custom**. To assign a key, select the current key beside a direction and press the replacement. Use a different key for each direction. Slide and merge animations respect your reduced-motion preference.

Under **Settings → Color scheme**, choose Forest, Ocean, or Sunset. The browser remembers your color scheme, controls, and language. English, Simplified Chinese, Spanish, French, and Japanese are available across the game, strategy guide, and Daily Challenge.

The game plays short sounds for merges, reaching 2048, and game over. Use **Settings → Sound** to turn them off or back on. The browser remembers your choice.

Choose **Obstacle** from **Mode** to play with two fixed blocks. Tiles cannot cross the blocks or spawn on them.

Choose **Puzzle** from **Mode** to pick a preset board and reach its target tile within the move limit. Puzzles use only the tiles on the starting board. **Retry** restores that board, and the browser saves progress for each puzzle separately.

Choose **90 seconds** from **Mode** to score as much as you can before time runs out. The clock starts on your first valid move and continues when you close or switch tabs. At the end of a run, Sumshift shows your final score and the timed personal best saved in your browser.

## Accounts and scores

Your board and score save automatically after each move. Reopen the game in the same browser to resume. Select **Sign in**, then **Create an account** to choose a username and password. Signing in also saves your regular board, score, best score, undo, and remaining strategy moves to the server, so you can resume from a different browser that connects to the same server.

The **Leaderboard** ranks players on that server by their saved 4×4 Classic best scores and shows each player's best merge streak in that mode. Players with equal scores share a rank. Daily Challenge progress is saved in the current browser by date and signed-in username or guest profile.

Open **Stats** to see the highest score, best merge streak, largest tile, and number of moves to the first recorded 2048. Each mode keeps its own records, and each Daily Challenge keeps stats for its date.

Open **Achievements** to see your badges. **First 2048** unlocks the first time you make a 2048 tile, **No Undo** unlocks when you reach 10,000 points before using Undo in that round, and **Puzzle Master** unlocks after you solve 10 different puzzles. A replay of the same puzzle keeps its completion recorded once. Guest badges are saved in the browser. Signed-in badges follow the account.

### Google sign-in on the Python server

With Google sign-in configured, **Continue with Google** appears in both the sign-in and signup forms. The first time a player signs in with Google, they choose the public username for their game account. Subsequent sign-ins restore that account, its game, and its best score. Existing username and password accounts continue to use their own credentials.

1. In Google Cloud, create a **Web application** OAuth client. Add `http://127.0.0.1:8000/api/auth/google/callback` as an **Authorized redirect URI**. If the OAuth app is in Testing, add the Google accounts you want to use as test users. [Google's OAuth setup guide](https://developers.google.com/identity/protocols/oauth2/web-server#creatingcred)
2. Install the optional Google authentication dependency in the Python environment you use to start Sumshift.

   ```sh
   python -m pip install "google-auth[requests]"
   ```

3. Set `SUMSHIFT_GOOGLE_CLIENT_ID` and `SUMSHIFT_GOOGLE_CLIENT_SECRET` in the server process environment, keeping the secret outside source control. Start the server and open the same host and port used in your Google redirect URI. To use `localhost` or a different port, set `SUMSHIFT_GOOGLE_REDIRECT_URI` to the full loopback HTTP callback and register that exact URI in Google Cloud. Set `--port` to match if you change the port.

For example, in PowerShell 7 you can enter the credentials without storing them in shell history.

```powershell
$env:SUMSHIFT_GOOGLE_CLIENT_ID = Read-Host 'Google OAuth client ID'
$env:SUMSHIFT_GOOGLE_CLIENT_SECRET = Read-Host 'Google OAuth client secret' -MaskInput
python server.py
```

## Strategy guide and assists

Open the **Strategy guide** for a worked example of how the five algorithms choose a move. In the game, pick an algorithm from the **Strategy** menu, then use **Preview** to see its suggested direction, merge points, and resulting board before the next tile appears. Use preview as often as you like. **Use strategy** applies the move and spends one of three assists available per round.

| Strategy | How it chooses a move |
| --- | --- |
| Corner and snake | Favors keeping the highest tile in a corner and arranging larger tiles early along a winding path from that corner. |
| Greedy search | Chooses the legal move with the most immediate merge points. |
| Minimax | Adds the current merge points to the best follow-up available after the worst possible next tile spawn. |
| Expectimax | Adds the current merge points to the expected value of the best follow-up, weighted by possible spawn locations and tile values. |
| Monte Carlo | Estimates the points from each legal move using 24 random continuations of up to seven moves, including the candidate move. |

## Daily Challenge

Open **Daily Challenge** and select **Play today’s challenge**. A new seed takes effect at midnight UTC. Players who make the same moves on a given date get the same tile spawns. Restarting the challenge returns to the same opening board.

The server checks for the current date's results at startup and at the UTC date change. When a report is needed, it runs the five strategies on the same five seeds, for 25 games total. The first seed is the one used by players. Simulation games keep going past 2048 until there are no legal moves. For each game, the server saves its seed, score, move count, and largest tile, along with each strategy's average score. The results view reads those records from SQLite and lets you select a date with saved results. When the server comes back online, it generates the current day's missing report.

To reproduce a batch independently, pass its challenge seed to the Node.js runner. The command prints the report as JSON.

```sh
node daily-simulate.js 2667729075
```

## How the project is organized

| Source | Role |
| --- | --- |
| [index.html](index.html), [styles.css](styles.css), [app.js](app.js) | Game page, controls, board animation, and strategy preview. |
| [game-engine.js](game-engine.js), [strategies-engine.js](strategies-engine.js) | Shared rules for moves, merges, spawns, and scoring, plus the five strategy implementations. Browser play and the simulator use these same engines. |
| [strategies.html](strategies.html), [i18n.js](i18n.js), `*-locales.js` | Strategy walkthrough, language settings, and translations. |
| [auth.js](auth.js), [progress.js](progress.js), [leaderboard.js](leaderboard.js) | Account dialogs, guest and account saves, and the leaderboard display. |
| [daily.html](daily.html), [daily-page.js](daily-page.js), [daily-random.js](daily-random.js) | Challenge and archive page, saved results display, and the seeded random streams shared with the simulator. |
| [server.py](server.py), [daily.py](daily.py), [daily-simulate.js](daily-simulate.js) | Local HTTP and SQLite services, daily scheduling, and the Node.js simulation worker. |

The Python server delivers the game at `/`, the guide at `/strategies`, and the challenge at `/daily`. It stores accounts, sessions, regular-game saves, and completed simulation reports in SQLite. Browser storage holds preferences, guest games, and Daily Challenge saves. The `instance/` directory is ignored by Git.

| JSON endpoint | Purpose |
| --- | --- |
| `GET /api/session` | Read the current sign-in state. |
| `POST /api/register`, `POST /api/login`, `POST /api/logout` | Manage accounts and sessions. |
| `GET /api/auth/google/start`, `GET /api/auth/google/callback` | Start Google sign-in and receive the authorization response when configured. |
| `POST /api/auth/google/complete`, `POST /api/auth/google/cancel` | Finish or cancel a first-time Google signup. |
| `GET /api/progress`, `POST /api/progress` | Read or update the signed-in player's game for the selected `mode` and `size`. Defaults to 4×4 Classic. Writes check the save revision. |
| `GET /api/achievements`, `POST /api/achievements` | Read or add the signed-in player's badges and puzzle completions. |
| `GET /api/leaderboard?page=1` | Read one page of ranked best scores with each player's best merge streak. |
| `GET /api/daily?date=YYYY-MM-DD` | Read a daily report and the available dates. Omit `date` for the current UTC day. |
