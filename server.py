"""Serve the local Sumshift game using Python and SQLite."""

# The browser plays each round. This loopback server serves the game assets,
# manages accounts and saved rounds, and exposes the Daily Challenge archive.
# The Daily Challenge worker runs separately from request handling.

import argparse
from collections import deque
from contextlib import closing
from datetime import date
import hashlib
import hmac
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import secrets
import sqlite3
import sys
from threading import BoundedSemaphore, Lock
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from daily import DailyChallenge, daily_date
from google_auth import GOOGLE_CALLBACK_PATH, GoogleOAuth, GoogleOAuthError


ROOT = Path(__file__).resolve().parent
DEFAULT_DB = ROOT / "instance" / "sumshift.sqlite3"
HOST = "127.0.0.1"
SESSION_COOKIE = "sumshift_session"
SESSION_SECONDS = 7 * 24 * 60 * 60
GOOGLE_AUTH_PATH = "/api/auth/google"
GOOGLE_START_PATH = f"{GOOGLE_AUTH_PATH}/start"
GOOGLE_COMPLETE_PATH = f"{GOOGLE_AUTH_PATH}/complete"
GOOGLE_CANCEL_PATH = f"{GOOGLE_AUTH_PATH}/cancel"
GOOGLE_ATTEMPT_COOKIE = "sumshift_google_attempt"
GOOGLE_SIGNUP_COOKIE = "sumshift_google_signup"
GOOGLE_FLOW_SECONDS = 10 * 60
MAX_REQUEST_BYTES = 4096
AUTH_ATTEMPT_LIMIT = 20
AUTH_ATTEMPT_WINDOW = 60
USERNAME_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{2,23}")
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")
MAX_SAFE_INTEGER = 2**53 - 1
LEADERBOARD_PAGE_SIZE = 25
ASSIST_LIMIT = 3
GOAL_TILE = 2048
OBSTACLE = -1
OBSTACLE_INDICES = {5, 10}
OBSTACLE_INDICES_BY_SIZE = {3: {1, 7}, 4: OBSTACLE_INDICES, 5: {6, 18}}
PROGRESS_TABLES = {"classic": "account_progress", "obstacle": "account_obstacle_progress"}
ACHIEVEMENT_FLAGS = ("reached2048", "noUndo10000")
ACHIEVEMENT_PUZZLE_PREFIX = "puzzle:"
# Puzzle presets run in the browser. Match the IDs in game-engine.js for account saves.
PUZZLE_IDS = frozenset((
    "256-in-8", "128-in-5", "512-in-10", "2048-in-12", "64-in-4",
    "128-in-6", "256-in-7", "512-in-8", "1024-in-9", "2048-in-10",
))
USERNAME_GUIDANCE = "Use 3–24 letters, numbers, underscores, or hyphens. Start with a letter or number."
# Each URL maps to an explicit asset under ROOT. Requests cannot name database
# files or arbitrary paths within the checkout.
STATIC_FILES = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/strategies": ("strategies.html", "text/html"),
    "/strategies.html": ("strategies.html", "text/html"),
    "/strategies.css": ("strategies.css", "text/css"),
    "/daily": ("daily.html", "text/html"),
    "/daily.html": ("daily.html", "text/html"),
    "/daily.css": ("daily.css", "text/css"),
    "/daily-page.js": ("daily-page.js", "text/javascript"),
    "/daily-locales.js": ("daily-locales.js", "text/javascript"),
    "/daily-random.js": ("daily-random.js", "text/javascript"),
    "/i18n.js": ("i18n.js", "text/javascript"),
    "/game-locales.js": ("game-locales.js", "text/javascript"),
    "/sounds.js": ("sounds.js", "text/javascript"),
    "/replay.js": ("replay.js", "text/javascript"),
    "/guide-locales.js": ("guide-locales.js", "text/javascript"),
    "/styles.css": ("styles.css", "text/css"),
    "/game-engine.js": ("game-engine.js", "text/javascript"),
    "/strategies-engine.js": ("strategies-engine.js", "text/javascript"),
    "/app.js": ("app.js", "text/javascript"),
    "/auth.js": ("auth.js", "text/javascript"),
    "/achievements.js": ("achievements.js", "text/javascript"),
    "/progress.js": ("progress.js", "text/javascript"),
    "/leaderboard.js": ("leaderboard.js", "text/javascript"),
}


class RequestError(Exception):
    """Carry an HTTP status and a client-safe message out of a handler."""

    def __init__(self, status, message, retry_after=None):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after


def password_digest(password, salt):
    """Derive the stored password digest with the user's scrypt salt."""
    return hashlib.scrypt(
        password, salt=salt, n=2**15, r=8, p=3, maxmem=64 * 1024 * 1024, dklen=32
    )


def token_digest(token):
    """Map a random bearer token to the value stored in SQLite."""
    return hashlib.sha256(token.encode("ascii")).digest()


def google_parameters(query):
    if len(query) > MAX_REQUEST_BYTES:
        raise ValueError("The Google sign-in query is too large.")
    return parse_qs(query, keep_blank_values=True, max_num_fields=12)


def google_return_path(value, outcome=None):
    """Build a relative redirect that can reopen the same Daily Challenge."""
    path, query = "/", {}
    try:
        target = urlsplit(value)
        if not (target.scheme or target.netloc or target.fragment) and target.path in {"/", "/index.html"}:
            path = target.path
            days = google_parameters(target.query).get("daily", [])
            if len(days) == 1 and date.fromisoformat(days[0]).isoformat() == days[0]:
                query["daily"] = days[0]
    except ValueError:
        pass
    if outcome:
        query["auth"] = outcome
    return f"{path}?{urlencode(query)}" if query else path


def is_game_count(value):
    # Scores, move counts and revisions travel through JavaScript numbers.
    # An exact type check excludes Python booleans from these integer fields.
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def is_game_tile(value):
    return is_game_count(value) and (value == 0 or (value >= 2 and (value & (value - 1)) == 0))


def leaderboard_page(query):
    """Read one bounded, positive page number, defaulting to the first."""
    invalid_page = "Choose a valid leaderboard page."
    try:
        pages = parse_qs(query, keep_blank_values=True, max_num_fields=10).get("page", ["1"])
    except ValueError as error:
        raise RequestError(HTTPStatus.BAD_REQUEST, invalid_page) from error
    if len(pages) != 1 or not re.fullmatch(r"[0-9]{1,9}", pages[0]) or int(pages[0]) == 0:
        raise RequestError(HTTPStatus.BAD_REQUEST, invalid_page)
    return int(pages[0])


def progress_options(query):
    """Read the mode and board size, defaulting to the existing Classic save."""
    invalid_mode = "Choose a valid game mode."
    try:
        options = parse_qs(query, keep_blank_values=True, max_num_fields=10)
    except ValueError as error:
        raise RequestError(HTTPStatus.BAD_REQUEST, invalid_mode) from error
    modes = options.get("mode", ["classic"])
    if len(modes) != 1 or modes[0] not in PROGRESS_TABLES:
        raise RequestError(HTTPStatus.BAD_REQUEST, invalid_mode)
    sizes = options.get("size", ["4"])
    if len(sizes) != 1 or sizes[0] not in ("3", "4", "5"):
        raise RequestError(HTTPStatus.BAD_REQUEST, "Choose a valid board size.")
    return modes[0], int(sizes[0])


def game_snapshot(value, mode="classic", size=4):
    """Project a browser snapshot onto the fields shared with the game engine."""
    if not isinstance(value, dict) or size not in OBSTACLE_INDICES_BY_SIZE:
        return None
    board = value.get("board")
    score = value.get("score")
    moves = value.get("moves")
    acknowledged = value.get("goalAcknowledged")
    blocked = OBSTACLE_INDICES_BY_SIZE[size] if mode == "obstacle" else ()
    if not (
        isinstance(board, list)
        and len(board) == size * size
        and all(
            (type(tile) is int and tile == OBSTACLE) if index in blocked else is_game_tile(tile)
            for index, tile in enumerate(board)
        )
        and is_game_count(score)
        and is_game_count(moves)
        and isinstance(acknowledged, bool)
        and (not acknowledged or max(board) >= GOAL_TILE)
    ):
        return None
    snapshot = {"board": board, "score": score, "moves": moves, "goalAcknowledged": acknowledged}
    if "streak" in value:
        streak = value["streak"]
        if not is_game_count(streak) or streak > moves:
            return None
        snapshot["streak"] = streak
    return snapshot


def game_stats(value):
    if not isinstance(value, dict) or not {"largestTile", "first2048Moves"} <= value.keys():
        return None
    largest = value["largestTile"]
    first = value["first2048Moves"]
    if not is_game_tile(largest) or (
        first is not None and (not is_game_count(first) or first == 0 or largest < GOAL_TILE)
    ):
        return None
    stats = {"largestTile": largest, "first2048Moves": first}
    if "bestStreak" in value:
        if not is_game_count(value["bestStreak"]):
            return None
        stats["bestStreak"] = value["bestStreak"]
    return stats


def merge_stats(saved, incoming):
    if saved is None:
        return incoming
    merged = {
        "largestTile": max(saved["largestTile"], incoming["largestTile"]),
        "first2048Moves": saved["first2048Moves"] or incoming["first2048Moves"],
    }
    if "bestStreak" in saved or "bestStreak" in incoming:
        merged["bestStreak"] = max(saved.get("bestStreak", 0), incoming.get("bestStreak", 0))
    return merged


def stats_for_round(round_state, saved=None):
    """Recover a legacy first 2048 only when the preceding move is known."""
    largest = max(round_state["board"])
    previous = round_state.get("previous")
    previous_largest = max(previous["board"]) if previous else 0
    # An explicit null can represent an earlier 2048 with an unknown move count.
    first = (
        round_state["moves"]
        if saved is None and previous and previous_largest < GOAL_TILE <= largest
        and round_state["moves"] == previous["moves"] + 1
        else None
    )
    observed = {
        "largestTile": max(largest, previous_largest),
        "first2048Moves": first,
    }
    if "bestStreak" in round_state:
        observed["bestStreak"] = round_state["bestStreak"]
    return merge_stats(saved, observed)


def encode_saved_round(progress):
    # Keep metadata in the existing SQLite column. The API promotes it out of the round.
    round_state = progress["round"]
    if "stats" in progress:
        round_state = {**round_state, "stats": progress["stats"]}
    return json.dumps(round_state)


def game_progress(value, mode="classic", size=4):
    """Validate and normalize the round, undo state, best score and optional stats.

    The browser supplies its completed state. These checks enforce the stored
    shape and consistency of the fields without replaying each move.
    """
    if not isinstance(value, dict):
        return None
    round_state = value.get("round")
    snapshot = game_snapshot(round_state, mode, size)
    best = value.get("best")
    if snapshot is None or not is_game_count(best) or best < snapshot["score"]:
        return None
    rewind_used = round_state.get("rewindUsed")
    if not isinstance(rewind_used, bool) or not {"lastSpawn", "previous"} <= round_state.keys():
        return None
    # Saves from before strategy assists were added restore all three uses.
    assists_used = round_state.get("assistsUsed", 0)
    if not is_game_count(assists_used) or assists_used > ASSIST_LIMIT:
        return None
    last_spawn = round_state["lastSpawn"]
    if last_spawn is not None and not (
        is_game_count(last_spawn) and last_spawn < len(snapshot["board"]) and snapshot["board"][last_spawn] in (2, 4)
    ):
        return None
    previous = None
    if round_state["previous"] is not None:
        previous = game_snapshot(round_state["previous"], mode, size)
        if (
            rewind_used or previous is None
            or previous["moves"] != snapshot["moves"] - 1
            or previous["score"] > snapshot["score"]
        ):
            return None
    if "streak" in snapshot or "bestStreak" in round_state:
        streak_best = round_state.get("bestStreak")
        if (
            "streak" not in snapshot or not is_game_count(streak_best)
            or streak_best < max(snapshot["streak"], previous.get("streak", 0) if previous else 0)
            or streak_best > snapshot["moves"] + int(rewind_used)
        ):
            return None
        snapshot["bestStreak"] = streak_best
    progress = {
        "round": {
            **snapshot,
            "rewindUsed": rewind_used,
            "previous": previous,
            "lastSpawn": last_spawn,
            "assistsUsed": assists_used,
        },
        "best": best,
    }
    if "stats" in value:
        stats = game_stats(value["stats"])
        if stats is None:
            return None
        progress["stats"] = stats
    return progress


def progress_key(user_id, mode, size):
    # The existing tables remain the source for 4×4 saves and leaderboard scores.
    if size == 4:
        return PROGRESS_TABLES[mode], {"user_id": user_id}
    return "account_sized_progress", {"user_id": user_id, "mode": mode, "board_size": size}


def achievement_keys(value):
    """Convert submitted milestones to unique keys before the database write."""
    puzzles = value.get("puzzles") if isinstance(value, dict) else None
    if not (
        isinstance(puzzles, list)
        and all(isinstance(value.get(flag), bool) for flag in ACHIEVEMENT_FLAGS)
        and all(isinstance(puzzle, str) and puzzle in PUZZLE_IDS for puzzle in puzzles)
    ):
        raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid achievements.")
    return {flag for flag in ACHIEVEMENT_FLAGS if value[flag]} | {
        ACHIEVEMENT_PUZZLE_PREFIX + puzzle for puzzle in puzzles
    }


class AccountStore:
    """Store accounts, sessions and a revisioned round per mode and size in SQLite."""

    def __init__(self, database):
        self.database = Path(database)
        self.database.parent.mkdir(parents=True, exist_ok=True)
        self.dummy_salt = secrets.token_bytes(16)
        self.dummy_digest = secrets.token_bytes(32)
        with closing(self.connect()) as db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY,
                    username TEXT NOT NULL,
                    username_key TEXT NOT NULL UNIQUE,
                    salt BLOB NOT NULL,
                    password_digest BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    token_digest BLOB PRIMARY KEY NOT NULL,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    expires_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
                CREATE TABLE IF NOT EXISTS account_progress (
                    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL,
                    round_json TEXT NOT NULL,
                    best INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS account_progress_best ON account_progress(best DESC);
                CREATE TABLE IF NOT EXISTS account_obstacle_progress (
                    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL,
                    round_json TEXT NOT NULL,
                    best INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS account_sized_progress (
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    mode TEXT NOT NULL CHECK (mode IN ('classic', 'obstacle')),
                    board_size INTEGER NOT NULL CHECK (board_size IN (3, 5)),
                    revision INTEGER NOT NULL,
                    round_json TEXT NOT NULL,
                    best INTEGER NOT NULL,
                    PRIMARY KEY (user_id, mode, board_size)
                );
                CREATE TABLE IF NOT EXISTS account_achievements (
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    achievement_key TEXT NOT NULL,
                    PRIMARY KEY (user_id, achievement_key)
                );
                CREATE TABLE IF NOT EXISTS google_identities (
                    subject TEXT PRIMARY KEY NOT NULL,
                    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS google_attempts (
                    token_digest BLOB PRIMARY KEY NOT NULL,
                    state_digest BLOB NOT NULL,
                    nonce TEXT NOT NULL,
                    verifier TEXT NOT NULL,
                    return_path TEXT NOT NULL,
                    previous_session BLOB,
                    expires_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS google_attempts_expiry ON google_attempts(expires_at);
                CREATE TABLE IF NOT EXISTS google_signups (
                    token_digest BLOB PRIMARY KEY NOT NULL,
                    subject TEXT NOT NULL,
                    expires_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS google_signups_expiry ON google_signups(expires_at);
                """
            )

    def connect(self):
        # Requests can run concurrently. Each operation owns its connection,
        # including the connection-local foreign-key setting.
        db = sqlite3.connect(self.database)
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def session_account(self, db, session):
        """Resolve a digested cookie token to a currently signed-in account."""
        if session is None:
            return None
        return db.execute(
            """
            SELECT users.id, users.username
            FROM sessions JOIN users ON sessions.user_id = users.id
            WHERE sessions.token_digest = ? AND sessions.expires_at > ?
            """,
            (session, int(time.time())),
        ).fetchone()

    def session_user(self, session):
        if session is None:
            return None
        with closing(self.connect()) as db:
            user = self.session_account(db, session)
        return {"username": user[1]} if user else None

    def progress_record(self, db, user_id, username, mode="classic", size=4):
        """Return the saved round or revision zero for an account's first save."""
        table, key = progress_key(user_id, mode, size)
        where = " AND ".join(f"{column} = ?" for column in key)
        saved = db.execute(
            f"SELECT revision, round_json, best FROM {table} WHERE {where}", tuple(key.values())
        ).fetchone()
        progress = None
        if saved:
            round_state = json.loads(saved[1])
            stats = round_state.pop("stats", None)
            progress = {"round": round_state, "best": saved[2]}
            if stats is not None:
                progress["stats"] = stats
        return {
            "username": username,
            "revision": saved[0] if saved else 0,
            "progress": progress,
        }

    def read_progress(self, session, mode="classic", size=4):
        with closing(self.connect()) as db, db:
            # Resolve the session and read the round from one database snapshot.
            db.execute("BEGIN")
            user = self.session_account(db, session)
            if user is None:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            return self.progress_record(db, *user, mode, size)

    def achievements_record(self, db, user_id, username):
        rows = db.execute(
            "SELECT achievement_key FROM account_achievements WHERE user_id = ? ORDER BY achievement_key",
            (user_id,),
        )
        keys = [key for (key,) in rows]
        return {
            "username": username,
            "achievements": {
                **{flag: flag in keys for flag in ACHIEVEMENT_FLAGS},
                "puzzles": [
                    key.removeprefix(ACHIEVEMENT_PUZZLE_PREFIX)
                    for key in keys if key.startswith(ACHIEVEMENT_PUZZLE_PREFIX)
                ],
            },
        }

    def read_achievements(self, session):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN")
            user = self.session_account(db, session)
            if user is None:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            return self.achievements_record(db, *user)

    def save_achievements(self, session, data):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            user = self.session_account(db, session)
            if user is None or data.get("username") != user[1]:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            keys = achievement_keys(data.get("achievements"))
            # Concurrent or repeated requests only add records for this account.
            db.executemany(
                "INSERT INTO account_achievements (user_id, achievement_key) VALUES (?, ?) "
                "ON CONFLICT (user_id, achievement_key) DO NOTHING",
                ((user[0], key) for key in keys),
            )
            return self.achievements_record(db, *user)

    def leaderboard(self, page):
        """Rank saved best scores across accounts, with shared ranks for ties."""
        with closing(self.connect()) as db:
            # Username orders rows within a tie. Fetch one extra row to decide
            # whether another page exists without running a separate count.
            rows = db.execute(
                """
                SELECT RANK() OVER (ORDER BY account_progress.best DESC),
                       users.username, account_progress.best,
                       MAX(COALESCE(json_extract(round_json, '$.stats.bestStreak'), 0),
                           COALESCE(json_extract(round_json, '$.bestStreak'), 0))
                FROM account_progress JOIN users ON account_progress.user_id = users.id
                ORDER BY account_progress.best DESC, users.username_key
                LIMIT ? OFFSET ?
                """,
                (LEADERBOARD_PAGE_SIZE + 1, (page - 1) * LEADERBOARD_PAGE_SIZE),
            ).fetchall()
        return {
            "players": [
                {"rank": rank, "username": username, "best": best, "bestStreak": streak_best}
                for rank, username, best, streak_best in rows[:LEADERBOARD_PAGE_SIZE]
            ],
            "page": page,
            "hasMore": len(rows) > LEADERBOARD_PAGE_SIZE,
        }

    def write_progress(self, db, user_id, mode, size, revision, progress):
        table, key = progress_key(user_id, mode, size)
        columns = ", ".join(key)
        placeholders = ", ".join("?" for _ in key)
        db.execute(
            f"""
            INSERT INTO {table} ({columns}, revision, round_json, best)
            VALUES ({placeholders}, ?, ?, ?)
            ON CONFLICT({columns}) DO UPDATE SET
                revision = excluded.revision, round_json = excluded.round_json, best = excluded.best
            """,
            (*key.values(), revision, encode_saved_round(progress), progress["best"]),
        )

    def save_progress(self, session, data, mode="classic", size=4):
        """Apply a save against the browser's last known revision.

        A stale revision receives the current round. A higher best score or
        new personal stats can still merge into that record, advancing its revision.
        """
        with closing(self.connect()) as db, db:
            # Take the write lock before reading the current revision, so two
            # tabs cannot both update a round against the same revision.
            db.execute("BEGIN IMMEDIATE")
            user = self.session_account(db, session)
            if user is None or data.get("username") != user[1]:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            revision = data.get("revision")
            progress = game_progress(data.get("progress"), mode, size)
            if not is_game_count(revision) or progress is None:
                raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid game progress.")

            current = self.progress_record(db, *user, mode, size)
            saved_progress = current["progress"]
            current_revision = current["revision"]
            user_id, username = user
            next_revision = current_revision + 1
            previous_stats = (
                stats_for_round(saved_progress["round"], saved_progress.get("stats"))
                if saved_progress is not None else None
            )
            incoming_stats = stats_for_round(progress["round"], progress.get("stats"))
            merged_stats = merge_stats(previous_stats, incoming_stats)
            best = max(progress["best"], saved_progress["best"]) if saved_progress else progress["best"]
            if revision != current_revision:
                if saved_progress is not None and (best > saved_progress["best"] or merged_stats != previous_stats):
                    saved_progress["best"] = best
                    if merged_stats != previous_stats:
                        saved_progress["stats"] = merged_stats
                    self.write_progress(db, user_id, mode, size, next_revision, saved_progress)
                    current["revision"] = next_revision
                return HTTPStatus.CONFLICT, current

            progress["best"] = best
            if "stats" in progress or (saved_progress and "stats" in saved_progress) or merged_stats != incoming_stats:
                progress["stats"] = merged_stats
            self.write_progress(db, user_id, mode, size, next_revision, progress)
            return HTTPStatus.OK, {"username": username, "revision": next_revision, "progress": progress}

    def new_session(self, db, user_id, previous_session):
        """Refresh the presented session and return a new cookie token."""
        now = int(time.time())
        token = secrets.token_urlsafe(32)
        db.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
        if previous_session is not None:
            db.execute("DELETE FROM sessions WHERE token_digest = ?", (previous_session,))
        db.execute(
            "INSERT INTO sessions (token_digest, user_id, expires_at) VALUES (?, ?, ?)",
            (token_digest(token), user_id, now + SESSION_SECONDS),
        )
        return token

    def register(self, username, password, previous_session):
        # Store the original spelling for display and use a lowercase key for
        # account lookup. Registration and session creation commit together.
        salt = secrets.token_bytes(16)
        digest = password_digest(password, salt)
        with closing(self.connect()) as db, db:
            created = db.execute(
                """
                INSERT INTO users (username, username_key, salt, password_digest)
                VALUES (?, ?, ?, ?) ON CONFLICT(username_key) DO NOTHING
                """,
                (username, username.lower(), salt, digest),
            )
            if created.rowcount == 0:
                raise RequestError(HTTPStatus.CONFLICT, "That username is already taken.")
            token = self.new_session(db, created.lastrowid, previous_session)
        return {"username": username}, token

    def login(self, username, password, previous_session):
        with closing(self.connect()) as db, db:
            user = db.execute(
                "SELECT id, username, salt, password_digest FROM users WHERE username_key = ?",
                (username.lower(),),
            ).fetchone()
            # Google-only accounts have an empty salt. Run the same dummy digest
            # for those accounts as for an unknown username.
            has_password = user is not None and bool(user[2])
            salt, expected = user[2:] if has_password else (self.dummy_salt, self.dummy_digest)
            matched = hmac.compare_digest(password_digest(password, salt), expected)
            if not has_password or not matched:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Incorrect username or password.")
            token = self.new_session(db, user[0], previous_session)
        return {"username": user[1]}, token

    def start_google_attempt(self, return_path, previous_session, previous_attempt, previous_signup):
        token = secrets.token_urlsafe(32)
        state = secrets.token_urlsafe(32)
        nonce = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(32)
        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM google_attempts WHERE expires_at <= ? OR token_digest = ?", (now, previous_attempt))
            db.execute("DELETE FROM google_signups WHERE expires_at <= ? OR token_digest = ?", (now, previous_signup))
            db.execute(
                """
                INSERT INTO google_attempts
                    (token_digest, state_digest, nonce, verifier, return_path, previous_session, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (token_digest(token), token_digest(state), nonce, verifier, return_path, previous_session, now + GOOGLE_FLOW_SECONDS),
            )
        return token, state, nonce, verifier

    def consume_google_attempt(self, attempt, state):
        if attempt is None or not TOKEN_PATTERN.fullmatch(state):
            return None
        with closing(self.connect()) as db, db:
            # Consume only a state that matches this browser. Release the write
            # lock before exchanging the code with Google.
            db.execute("BEGIN IMMEDIATE")
            record = db.execute(
                """
                SELECT nonce, verifier, return_path, previous_session FROM google_attempts
                WHERE token_digest = ? AND state_digest = ? AND expires_at > ?
                """,
                (attempt, token_digest(state), int(time.time())),
            ).fetchone()
            if record is not None:
                db.execute("DELETE FROM google_attempts WHERE token_digest = ?", (attempt,))
        return record

    def google_account(self, db, subject):
        return db.execute(
            """
            SELECT users.id, users.username FROM google_identities
            JOIN users ON google_identities.user_id = users.id WHERE google_identities.subject = ?
            """,
            (subject,),
        ).fetchone()

    def sign_in_or_start_google_signup(self, subject, previous_session):
        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            user = self.google_account(db, subject)
            if user is not None:
                return self.new_session(db, user[0], previous_session), None
            signup = secrets.token_urlsafe(32)
            db.execute("DELETE FROM google_signups WHERE expires_at <= ?", (now,))
            db.execute(
                "INSERT INTO google_signups (token_digest, subject, expires_at) VALUES (?, ?, ?)",
                (token_digest(signup), subject, now + GOOGLE_FLOW_SECONDS),
            )
        return None, signup

    def google_signup_pending(self, signup):
        if signup is None:
            return False
        with closing(self.connect()) as db:
            return db.execute(
                "SELECT 1 FROM google_signups WHERE token_digest = ? AND expires_at > ?",
                (signup, int(time.time())),
            ).fetchone() is not None

    def complete_google_signup(self, signup, username, previous_session):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            verified = db.execute(
                "SELECT subject FROM google_signups WHERE token_digest = ? AND expires_at > ?",
                (signup, int(time.time())),
            ).fetchone()
            if verified is None:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Google sign-up expired. Continue with Google again.")
            subject = verified[0]
            user = self.google_account(db, subject)
            if user is None:
                created = db.execute(
                    """
                    INSERT INTO users (username, username_key, salt, password_digest)
                    VALUES (?, ?, ?, ?) ON CONFLICT(username_key) DO NOTHING
                    """,
                    (username, username.lower(), b"", b""),
                )
                if created.rowcount == 0:
                    raise RequestError(HTTPStatus.CONFLICT, "That username is already taken.")
                user = created.lastrowid, username
                db.execute("INSERT INTO google_identities (subject, user_id) VALUES (?, ?)", (subject, user[0]))
            # A second browser may have finished signup for this Google subject.
            # The first account and its chosen username continue to own the save.
            db.execute("DELETE FROM google_signups WHERE token_digest = ?", (signup,))
            token = self.new_session(db, user[0], previous_session)
        return {"username": user[1]}, token

    def cancel_google_signup(self, signup):
        if signup is not None:
            with closing(self.connect()) as db, db:
                db.execute("DELETE FROM google_signups WHERE token_digest = ?", (signup,))

    def logout(self, session):
        if session is not None:
            with closing(self.connect()) as db, db:
                db.execute("DELETE FROM sessions WHERE token_digest = ?", (session,))


class SumshiftServer(ThreadingHTTPServer):
    """Wire threaded HTTP requests to the account store and daily worker."""

    def __init__(self, port, database, node=None, google=None):
        self.accounts = AccountStore(database)
        self.daily = DailyChallenge(database, node)
        # These process-wide limits bound concurrent password derivations and
        # the number of authentication attempts admitted in a rolling window.
        self.auth_slots = BoundedSemaphore(2)
        self.google_slots = BoundedSemaphore(2)
        self.attempts = deque()
        self.attempts_lock = Lock()
        super().__init__((HOST, port), SumshiftHandler)
        try:
            if google is None:
                google = GoogleOAuth.from_environment(self.server_port)
                if google is not None:
                    callback = urlsplit(google.redirect_uri)
                    if (
                        callback.scheme != "http" or callback.hostname not in {HOST, "localhost"}
                        or (callback.port or 80) != self.server_port
                    ):
                        raise GoogleOAuthError(
                            "SUMSHIFT_GOOGLE_REDIRECT_URI must use http://127.0.0.1 or http://localhost "
                            f"on this server's port ({self.server_port})."
                        )
            self.google = google
        except GoogleOAuthError:
            super().server_close()
            raise
        self.daily.start()

    def server_close(self):
        self.daily.close()
        super().server_close()

    def admit_auth_attempt(self):
        """Claim a slot in the rolling rate limit using the monotonic clock."""
        with self.attempts_lock:
            now = time.monotonic()
            while self.attempts and self.attempts[0] <= now - AUTH_ATTEMPT_WINDOW:
                self.attempts.popleft()
            if len(self.attempts) >= AUTH_ATTEMPT_LIMIT:
                retry_after = max(1, int(self.attempts[0] + AUTH_ATTEMPT_WINDOW - now) + 1)
                raise RequestError(
                    HTTPStatus.TOO_MANY_REQUESTS,
                    "Too many sign-in attempts. Try again in a minute.",
                    retry_after,
                )
            self.attempts.append(now)


class SumshiftHandler(BaseHTTPRequestHandler):
    """Serve game assets and JSON requests within the local server origin."""

    server_version = "Sumshift"
    sys_version = ""
    timeout = 10

    def do_GET(self):
        self.dispatch()

    def do_HEAD(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def log_message(self, format, *args):
        # Request targets may contain text typed by a client.
        pass

    def dispatch(self):
        # GET and HEAD share the read routes and response metadata. HEAD
        # omits the body. POST is dispatched separately as a write request.
        route, _, query = self.path.partition("?")
        google_callback = self.command == "GET" and route == GOOGLE_CALLBACK_PATH
        try:
            # Google may redirect from another origin. The callback authenticates
            # the browser with its one-time state and still requires a local Host.
            self.verify_origin(check_origin=not google_callback)
            if self.command == "POST":
                self.handle_post(route, query)
            elif route == "/api/session":
                self.send_session()
            elif self.command == "GET" and route == GOOGLE_START_PATH:
                self.start_google(query)
            elif google_callback:
                self.finish_google(query)
            elif route == "/api/progress":
                self.send_json(
                    HTTPStatus.OK, self.server.accounts.read_progress(self.session(), *progress_options(query))
                )
            elif route == "/api/achievements":
                self.send_json(HTTPStatus.OK, self.server.accounts.read_achievements(self.session()))
            elif route == "/api/leaderboard":
                self.send_json(HTTPStatus.OK, self.server.accounts.leaderboard(leaderboard_page(query)))
            elif route == "/api/daily":
                self.send_daily_results(query)
            elif route in STATIC_FILES:
                filename, content_type = STATIC_FILES[route]
                body = (ROOT / filename).read_bytes()
                self.send_body(HTTPStatus.OK, content_type, body, {"Cache-Control": "no-cache"})
            else:
                raise RequestError(HTTPStatus.NOT_FOUND, "Page not found.")
        except RequestError as error:
            headers = {"Retry-After": str(error.retry_after)} if error.retry_after else None
            self.send_json(error.status, {"error": str(error)}, headers)
        except FileNotFoundError:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Page not found."})
        except (sqlite3.Error, ValueError):
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Accounts are temporarily unavailable."})

    def send_daily_results(self, query):
        """Serve stored daily results without starting a simulation in the request."""
        try:
            selected = daily_date(query)
        except ValueError as error:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Choose a valid date in YYYY-MM-DD format.") from error
        try:
            report = self.server.daily.report(selected)
        except sqlite3.Error as error:
            raise RequestError(HTTPStatus.SERVICE_UNAVAILABLE, "Daily Challenge results are temporarily unavailable.") from error
        self.send_json(HTTPStatus.OK, report)

    def verify_origin(self, check_origin=True):
        """Require a local Host and check the Origin on same-origin routes."""
        hosts = self.headers.get_all("Host", [])
        port = self.server.server_port
        allowed = {f"localhost:{port}", f"{HOST}:{port}"}
        if port == 80:
            allowed.update(("localhost", HOST))
        if len(hosts) != 1 or hosts[0].lower() not in allowed:
            raise RequestError(HTTPStatus.FORBIDDEN, "Open Sumshift at its local server address.")
        origins = self.headers.get_all("Origin", [])
        if check_origin and origins and (len(origins) != 1 or origins[0].lower() != f"http://{hosts[0].lower()}"):
            raise RequestError(HTTPStatus.FORBIDDEN, "This request must come from the Sumshift page.")

    def google_enabled(self):
        google = self.server.google
        if google is None:
            return False
        configured = urlsplit(google.redirect_uri)
        current = urlsplit(f"http://{self.headers['Host']}")
        return configured.scheme == current.scheme and (
            configured.hostname, configured.port or 80
        ) == (current.hostname, current.port or 80)

    def require_google(self):
        if not self.google_enabled():
            raise RequestError(HTTPStatus.NOT_FOUND, "Google sign-in is unavailable at this address.")

    def send_session(self, cookies=(), signup=None):
        enabled = self.google_enabled()
        accounts = self.server.accounts
        if signup is None:
            signup = enabled and accounts.google_signup_pending(self.cookie_digest(GOOGLE_SIGNUP_COOKIE))
        self.send_json(HTTPStatus.OK, {
            "user": accounts.session_user(self.session()),
            "googleEnabled": enabled,
            "googleSignupPending": signup,
        }, cookies=cookies)

    def start_google(self, query):
        self.require_google()
        if self.headers.get("Sec-Fetch-Site") not in {None, "none", "same-origin"}:
            raise RequestError(HTTPStatus.FORBIDDEN, "This request must come from the Sumshift page.")
        try:
            paths = google_parameters(query).get("return_to", ["/"])
            if len(paths) != 1:
                raise ValueError("Expected a single return path.")
        except ValueError as error:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid Google sign-in request.") from error
        self.server.admit_auth_attempt()
        attempt, state, nonce, verifier = self.server.accounts.start_google_attempt(
            google_return_path(paths[0]), self.session(), self.cookie_digest(GOOGLE_ATTEMPT_COOKIE),
            self.cookie_digest(GOOGLE_SIGNUP_COOKIE),
        )
        self.send_redirect(self.server.google.authorization_url(state, nonce, verifier), (
            self.google_cookie(GOOGLE_ATTEMPT_COOKIE, attempt),
            self.google_cookie(GOOGLE_SIGNUP_COOKIE, ""),
        ))

    def finish_google(self, query):
        self.require_google()
        try:
            params = google_parameters(query)
        except ValueError:
            params = {}
        states = params.get("state", [])
        accounts = self.server.accounts
        attempt = None
        if len(states) == 1:
            attempt = accounts.consume_google_attempt(self.cookie_digest(GOOGLE_ATTEMPT_COOKIE), states[0])
        if attempt is None:
            self.send_redirect(google_return_path("/", "google-error"))
            return

        nonce, verifier, return_path, previous_session = attempt
        clear_attempt = self.google_cookie(GOOGLE_ATTEMPT_COOKIE, "")
        errors, codes = params.get("error", []), params.get("code", [])
        if errors == ["access_denied"] and not codes:
            self.send_redirect(google_return_path(return_path, "google-canceled"), (clear_attempt,))
            return
        error_path = google_return_path(return_path, "google-error")
        if errors or len(codes) != 1 or not codes[0] or not self.server.google_slots.acquire(blocking=False):
            self.send_redirect(error_path, (clear_attempt,))
            return
        try:
            subject = self.server.google.exchange(codes[0], nonce, verifier)
        except GoogleOAuthError:
            self.send_redirect(error_path, (clear_attempt,))
            return
        finally:
            self.server.google_slots.release()

        token, signup = accounts.sign_in_or_start_google_signup(subject, previous_session)
        cookie = self.session_cookie(token) if token else self.google_cookie(GOOGLE_SIGNUP_COOKIE, signup)
        self.send_redirect(return_path, (clear_attempt, cookie))

    def handle_google_signup(self, route):
        self.require_google()
        data = self.read_json()
        accounts = self.server.accounts
        signup = self.cookie_digest(GOOGLE_SIGNUP_COOKIE)
        clear_signup = self.google_cookie(GOOGLE_SIGNUP_COOKIE, "")
        if route == GOOGLE_CANCEL_PATH:
            accounts.cancel_google_signup(signup)
            self.send_session(cookies=(clear_signup,), signup=False)
            return

        username = data.get("username")
        if not isinstance(username, str) or not USERNAME_PATTERN.fullmatch(username):
            raise RequestError(HTTPStatus.BAD_REQUEST, USERNAME_GUIDANCE)
        user, token = accounts.complete_google_signup(signup, username, self.session())
        self.send_json(HTTPStatus.CREATED, {
            "user": user, "googleEnabled": True, "googleSignupPending": False,
        }, cookies=(self.session_cookie(token), clear_signup))

    def handle_post(self, route, query=""):
        if route == "/api/progress":
            options = progress_options(query)
            status, progress = self.server.accounts.save_progress(self.session(), self.read_json(), *options)
            self.send_json(status, progress)
            return
        if route == "/api/achievements":
            self.send_json(HTTPStatus.OK, self.server.accounts.save_achievements(self.session(), self.read_json()))
            return
        if route in {GOOGLE_COMPLETE_PATH, GOOGLE_CANCEL_PATH}:
            self.handle_google_signup(route)
            return
        if route not in {"/api/register", "/api/login", "/api/logout"}:
            raise RequestError(HTTPStatus.NOT_FOUND, "Page not found.")
        data = self.read_json()
        session = self.session()
        if route == "/api/logout":
            self.server.accounts.logout(session)
            self.send_user(HTTPStatus.OK, None, "")
            return

        register = route == "/api/register"
        username, password = self.credentials(data, register)
        if not self.server.auth_slots.acquire(blocking=False):
            raise RequestError(HTTPStatus.TOO_MANY_REQUESTS, "Try again in a moment.", 1)
        try:
            self.server.admit_auth_attempt()
            if register:
                user, token = self.server.accounts.register(username, password, session)
            else:
                user, token = self.server.accounts.login(username, password, session)
        finally:
            self.server.auth_slots.release()
        self.send_user(HTTPStatus.CREATED if register else HTTPStatus.OK, user, token)

    def read_json(self):
        """Read one bounded, length-delimited UTF-8 JSON object."""
        if self.headers.get_content_type() != "application/json":
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Send a JSON request.")
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid request body.")
        if not re.fullmatch(r"[0-9]+", lengths[0]):
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid request body.")
        if len(lengths[0]) > 4 or int(lengths[0]) > MAX_REQUEST_BYTES:
            raise RequestError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Request body is too large.")
        length = int(lengths[0])
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("Incomplete JSON request.")
            data = json.loads(body.decode("utf-8"))
        except TimeoutError as error:
            raise RequestError(HTTPStatus.REQUEST_TIMEOUT, "Request body timed out.") from error
        except (ValueError, RecursionError) as error:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid JSON request.") from error
        if not isinstance(data, dict):
            raise RequestError(HTTPStatus.BAD_REQUEST, "Send a JSON object.")
        return data

    def credentials(self, data, register):
        # Registration returns field-specific guidance. Login uses a single
        # failure message for malformed and incorrect credentials.
        username, password = data.get("username"), data.get("password")
        username_valid = isinstance(username, str) and USERNAME_PATTERN.fullmatch(username)
        if not username_valid and register:
            raise RequestError(HTTPStatus.BAD_REQUEST, USERNAME_GUIDANCE)
        encoded = None
        if isinstance(password, str) and 15 <= len(password) <= 128:
            try:
                encoded = password.encode("utf-8")
            except UnicodeEncodeError:
                pass
        if encoded is None and register:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Use a password with 15–128 characters.")
        if not username_valid or encoded is None:
            raise RequestError(HTTPStatus.UNAUTHORIZED, "Incorrect username or password.")
        return username, encoded

    def session(self):
        """Read the session cookie and return its digest for a database lookup."""
        return self.cookie_digest(SESSION_COOKIE)

    def cookie_digest(self, name):
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            return None
        cookie = cookies.get(name)
        return token_digest(cookie.value) if cookie and TOKEN_PATTERN.fullmatch(cookie.value) else None

    @staticmethod
    def session_cookie(token):
        age = SESSION_SECONDS if token else 0
        return f"{SESSION_COOKIE}={token}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict"

    @staticmethod
    def google_cookie(name, token):
        # A cross-site top-level callback needs Lax for the attempt cookie.
        # Pending signups must also be visible to the session-status endpoint.
        path = GOOGLE_AUTH_PATH if name == GOOGLE_ATTEMPT_COOKIE else "/api"
        age = GOOGLE_FLOW_SECONDS if token else 0
        return f"{name}={token}; Path={path}; Max-Age={age}; HttpOnly; SameSite=Lax"

    def send_user(self, status, user, token):
        # Keep the token in an HTTP-only cookie. Logout expires that cookie
        # and returns the same user envelope as login and registration.
        self.send_json(status, {"user": user}, cookies=(self.session_cookie(token),))

    def send_redirect(self, location, cookies=()):
        self.send_body(HTTPStatus.SEE_OTHER, "text/plain", b"", {
            "Location": location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        }, cookies=cookies)

    def send_json(self, status, data, headers=None, cookies=()):
        body = json.dumps(data).encode("utf-8")
        self.send_body(status, "application/json", body, {"Cache-Control": "no-store", **(headers or {})}, cookies=cookies)

    def send_body(self, status, content_type, body, headers, cookies=()):
        self.send_response(status)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        for name, value in headers.items():
            self.send_header(name, value)
        for cookie in cookies:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


def make_server(port=8000, database=DEFAULT_DB, node=None, google=None):
    """Create a loopback server, optionally with a separate database or port."""
    return SumshiftServer(port, database, node, google)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="SQLite database path")
    parser.add_argument("--node", help="Node.js executable used to generate Daily Challenge results")
    options = parser.parse_args()
    if not 0 <= options.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    try:
        server = make_server(options.port, options.db, options.node)
    except GoogleOAuthError as error:
        parser.error(str(error))
    with server:
        if server.daily.node is None:
            print("Set --node or add Node.js to PATH to generate Daily Challenge results.", file=sys.stderr)
        print(f"Sumshift is running at http://{HOST}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
