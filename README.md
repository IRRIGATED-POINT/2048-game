# Sumshift

Slide matching tiles together until you reach 2048. Move with the arrow keys, WASD, or a swipe.

## Run locally

From the workspace directory, start the game with Python 3.10 or later.

```sh
python server.py
```

Open [Sumshift on localhost](http://127.0.0.1:8000/). Select **Sign in**, then **Create an account** to choose a username and password. You can sign out from the account menu and sign back in with the same credentials.

Open **Settings** to select English, Simplified Chinese, Spanish, French, or Japanese. The browser remembers your choice for the game and strategy guide.

Under **Movement keys** in **Settings**, choose arrow keys, WASD, both, or **Custom**. To set a custom key, select the key beside a direction and press the new key. The browser remembers your controls, and you can still swipe to move.

Accounts, sessions, and saved games are stored in `instance/sumshift.sqlite3`. Sign in to resume your board, score, best score, and available undo from another browser using the same server. Each account has its own save. Guest progress is saved in the current browser.

Select **Leaderboard** to see the highest saved account scores on the server. Players with the same best score share a rank.

Open **Strategy guide** from the game to compare approaches to choosing moves in 2048.
Choose an algorithm and select **Preview** to see its recommended slide and the resulting board before the next tile spawns. Previewing is free. **Use strategy** plays the recommended move and spends one of three uses per round. Undo moves the tiles back and keeps the strategy use counted.

## Daily Challenge

Open **Daily Challenge** to play the shared board for the current UTC date or view an earlier day's saved simulation results. Restarting the challenge uses the same seed. Challenge progress is saved in the current browser, separately from regular games.

The server runs five games per strategy in the background when it starts and finds today's results missing, or when a new UTC day starts. All five strategies use the same five seeds, including the player seed. The server saves each game's score, moves, and largest tile, plus each strategy's average score, in the SQLite database. Opening the results page reads those saved results.

The simulation worker needs `node` on the server's `PATH`. If Node.js is installed elsewhere, start the server with `python server.py --node /path/to/node`. With the server offline, new results are generated for the current day when it starts again.

Use `--port` to choose another local port or `--db` to choose a database file. For guest play, you can also open `index.html` directly.
