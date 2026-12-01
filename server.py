"""Serve the local Sumshift game using Python and SQLite."""

# The browser plays each round. This loopback server serves the game assets,
# manages accounts and saved rounds, and exposes the Daily Challenge archive.
# The Daily Challenge worker runs separately from request handling.

import argparse
from collections import deque
from contextlib import closing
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
from urllib.parse import parse_qs

from daily import DailyChallenge, daily_date


ROOT = Path(__file__).resolve().parent
DEFAULT_DB = ROOT / "instance" / "sumshift.sqlite3"
HOST = "127.0.0.1"
SESSION_COOKIE = "sumshift_session"
SESSION_SECONDS = 7 * 24 * 60 * 60
MAX_REQUEST_BYTES = 4096
AUTH_ATTEMPT_LIMIT = 20
AUTH_ATTEMPT_WINDOW = 60
USERNAME_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{2,23}")
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")
MAX_SAFE_INTEGER = 2**53 - 1
LEADERBOARD_PAGE_SIZE = 25
ASSIST_LIMIT = 3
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
    "/guide-locales.js": ("guide-locales.js", "text/javascript"),
    "/styles.css": ("styles.css", "text/css"),
    "/game-engine.js": ("game-engine.js", "text/javascript"),
    "/strategies-engine.js": ("strategies-engine.js", "text/javascript"),
    "/app.js": ("app.js", "text/javascript"),
    "/auth.js": ("auth.js", "text/javascript"),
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


def game_snapshot(value):
    """Project a browser snapshot onto the fields shared with the game engine."""
    if not isinstance(value, dict):
        return None
    board = value.get("board")
    score = value.get("score")
    moves = value.get("moves")
    acknowledged = value.get("goalAcknowledged")
    if not (
        isinstance(board, list)
        and len(board) == 16
        and all(is_game_tile(tile) for tile in board)
        and is_game_count(score)
        and is_game_count(moves)
        and isinstance(acknowledged, bool)
        and (not acknowledged or max(board) >= 2048)
    ):
        return None
    return {"board": board, "score": score, "moves": moves, "goalAcknowledged": acknowledged}


def game_progress(value):
    """Validate and normalize the current round, undo state and best score.

    The browser supplies its completed state. These checks enforce the stored
    shape and consistency of the fields without replaying each move.
    """
    if not isinstance(value, dict):
        return None
    round_state = value.get("round")
    snapshot = game_snapshot(round_state)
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
        is_game_count(last_spawn) and last_spawn < 16 and snapshot["board"][last_spawn] in (2, 4)
    ):
        return None
    previous = None
    if round_state["previous"] is not None:
        previous = game_snapshot(round_state["previous"])
        if (
            rewind_used or previous is None
            or previous["moves"] != snapshot["moves"] - 1
            or previous["score"] > snapshot["score"]
        ):
            return None
    return {
        "round": {
            **snapshot,
            "rewindUsed": rewind_used,
            "previous": previous,
            "lastSpawn": last_spawn,
            "assistsUsed": assists_used,
        },
        "best": best,
    }


class AccountStore:
    """Store accounts, sessions and one revisioned round per user in SQLite."""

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

    def progress_record(self, db, user_id, username):
        """Return the saved round or revision zero for an account's first save."""
        saved = db.execute(
            "SELECT revision, round_json, best FROM account_progress WHERE user_id = ?", (user_id,)
        ).fetchone()
        return {
            "username": username,
            "revision": saved[0] if saved else 0,
            "progress": {"round": json.loads(saved[1]), "best": saved[2]} if saved else None,
        }

    def read_progress(self, session):
        with closing(self.connect()) as db, db:
            # Resolve the session and read the round from one database snapshot.
            db.execute("BEGIN")
            user = self.session_account(db, session)
            if user is None:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            return self.progress_record(db, *user)

    def leaderboard(self, page):
        """Rank saved best scores across accounts, with shared ranks for ties."""
        with closing(self.connect()) as db:
            # Username orders rows within a tie. Fetch one extra row to decide
            # whether another page exists without running a separate count.
            rows = db.execute(
                """
                SELECT RANK() OVER (ORDER BY account_progress.best DESC),
                       users.username, account_progress.best
                FROM account_progress JOIN users ON account_progress.user_id = users.id
                ORDER BY account_progress.best DESC, users.username_key
                LIMIT ? OFFSET ?
                """,
                (LEADERBOARD_PAGE_SIZE + 1, (page - 1) * LEADERBOARD_PAGE_SIZE),
            ).fetchall()
        return {
            "players": [
                {"rank": rank, "username": username, "best": best}
                for rank, username, best in rows[:LEADERBOARD_PAGE_SIZE]
            ],
            "page": page,
            "hasMore": len(rows) > LEADERBOARD_PAGE_SIZE,
        }

    def save_progress(self, session, data):
        """Apply a save against the browser's last known revision.

        A stale revision receives the current round. A higher reported best
        score can still merge into that round's record, advancing its revision.
        """
        with closing(self.connect()) as db, db:
            # Take the write lock before reading the current revision, so two
            # tabs cannot both update a round against the same revision.
            db.execute("BEGIN IMMEDIATE")
            user = self.session_account(db, session)
            if user is None or data.get("username") != user[1]:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Sign in to access account progress.")
            revision = data.get("revision")
            progress = game_progress(data.get("progress"))
            if not is_game_count(revision) or progress is None:
                raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid game progress.")

            current = self.progress_record(db, *user)
            saved_progress = current["progress"]
            current_revision = current["revision"]
            user_id, username = user
            next_revision = current_revision + 1
            if revision != current_revision:
                if saved_progress is not None and progress["best"] > saved_progress["best"]:
                    db.execute(
                        "UPDATE account_progress SET best = ?, revision = ? WHERE user_id = ?",
                        (progress["best"], next_revision, user_id),
                    )
                    saved_progress["best"] = progress["best"]
                    current["revision"] = next_revision
                return HTTPStatus.CONFLICT, current

            if saved_progress is not None:
                progress["best"] = max(progress["best"], saved_progress["best"])
            db.execute(
                """
                INSERT INTO account_progress (user_id, revision, round_json, best)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    revision = excluded.revision, round_json = excluded.round_json, best = excluded.best
                """,
                (user_id, next_revision, json.dumps(progress["round"]), progress["best"]),
            )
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
            # Run the same digest operation for an unknown username before
            # returning the same credential error used for a wrong password.
            salt, expected = user[2:] if user else (self.dummy_salt, self.dummy_digest)
            matched = hmac.compare_digest(password_digest(password, salt), expected)
            if user is None or not matched:
                raise RequestError(HTTPStatus.UNAUTHORIZED, "Incorrect username or password.")
            token = self.new_session(db, user[0], previous_session)
        return {"username": user[1]}, token

    def logout(self, session):
        if session is not None:
            with closing(self.connect()) as db, db:
                db.execute("DELETE FROM sessions WHERE token_digest = ?", (session,))


class SumshiftServer(ThreadingHTTPServer):
    """Wire threaded HTTP requests to the account store and daily worker."""

    def __init__(self, port, database, node=None):
        self.accounts = AccountStore(database)
        self.daily = DailyChallenge(database, node)
        # These process-wide limits bound concurrent password derivations and
        # the number of authentication attempts admitted in a rolling window.
        self.auth_slots = BoundedSemaphore(2)
        self.attempts = deque()
        self.attempts_lock = Lock()
        super().__init__((HOST, port), SumshiftHandler)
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
        try:
            self.verify_origin()
            if self.command == "POST":
                self.handle_post(route)
            elif route == "/api/session":
                self.send_json(HTTPStatus.OK, {"user": self.server.accounts.session_user(self.session())})
            elif route == "/api/progress":
                self.send_json(HTTPStatus.OK, self.server.accounts.read_progress(self.session()))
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

    def verify_origin(self):
        """Require a local Host and the same origin when an Origin is supplied."""
        hosts = self.headers.get_all("Host", [])
        port = self.server.server_port
        allowed = {f"localhost:{port}", f"{HOST}:{port}"}
        if port == 80:
            allowed.update(("localhost", HOST))
        if len(hosts) != 1 or hosts[0].lower() not in allowed:
            raise RequestError(HTTPStatus.FORBIDDEN, "Open Sumshift at its local server address.")
        origins = self.headers.get_all("Origin", [])
        if origins and (len(origins) != 1 or origins[0].lower() != f"http://{hosts[0].lower()}"):
            raise RequestError(HTTPStatus.FORBIDDEN, "This request must come from the Sumshift page.")

    def handle_post(self, route):
        if route == "/api/progress":
            status, progress = self.server.accounts.save_progress(self.session(), self.read_json())
            self.send_json(status, progress)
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
            raise RequestError(
                HTTPStatus.BAD_REQUEST,
                "Use 3–24 letters, numbers, underscores, or hyphens. Start with a letter or number.",
            )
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
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            return None
        cookie = cookies.get(SESSION_COOKIE)
        return token_digest(cookie.value) if cookie and TOKEN_PATTERN.fullmatch(cookie.value) else None

    def send_user(self, status, user, token):
        # Keep the token in an HTTP-only cookie. Logout expires that cookie
        # and returns the same user envelope as login and registration.
        age = SESSION_SECONDS if token else 0
        cookie = f"{SESSION_COOKIE}={token}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict"
        self.send_json(status, {"user": user}, {"Set-Cookie": cookie})

    def send_json(self, status, data, headers=None):
        body = json.dumps(data).encode("utf-8")
        self.send_body(status, "application/json", body, {"Cache-Control": "no-store", **(headers or {})})

    def send_body(self, status, content_type, body, headers):
        self.send_response(status)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


def make_server(port=8000, database=DEFAULT_DB, node=None):
    """Create a loopback server, optionally with a separate database or port."""
    return SumshiftServer(port, database, node)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="SQLite database path")
    parser.add_argument("--node", help="Node.js executable used to generate Daily Challenge results")
    options = parser.parse_args()
    if not 0 <= options.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    with make_server(options.port, options.db, options.node) as server:
        if server.daily.node is None:
            print("Set --node or add Node.js to PATH to generate Daily Challenge results.", file=sys.stderr)
        print(f"Sumshift is running at http://{HOST}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
