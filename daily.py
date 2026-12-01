"""Generate and read the daily Sumshift strategy results."""

# The local server's background worker runs the same engines as the browser
# through Node. HTTP requests read completed SQLite reports and the archive of
# dates. Pending work stays outside that archive until its result is saved.

from contextlib import closing
from datetime import date, datetime, timedelta, timezone
import json
import logging
from pathlib import Path
import secrets
import shutil
import sqlite3
import subprocess
from threading import Event, Thread
import time
from urllib.parse import parse_qs


LOGGER = logging.getLogger(__name__)
SIMULATOR = Path(__file__).with_name("daily-simulate.js").resolve()
ALGORITHMS = ("corner", "greedy", "minimax", "expectimax", "monte-carlo")
RUNS_PER_ALGORITHM = 5
MAX_SEED = 2**32 - 1
MAX_SAFE_INTEGER = 2**53 - 1
SIMULATION_TIMEOUT = 180
# Allow the child to time out and its owner to record the outcome before
# another worker can reclaim the same UTC date.
LEASE_SECONDS = SIMULATION_TIMEOUT + 30
CHECK_INTERVAL = 60


def daily_date(query):
    """Parse an optional canonical date. None tells the caller to use today."""
    values = parse_qs(query, keep_blank_values=True, max_num_fields=10).get("date")
    if values is None:
        return None
    if len(values) != 1:
        raise ValueError("Expected a single date.")
    selected = date.fromisoformat(values[0])
    if selected.isoformat() != values[0]:
        raise ValueError("Expected a date in YYYY-MM-DD format.")
    return selected


def seed_for_date(day):
    """Match the date-to-seed mapping in daily-random.js."""
    return (day.year * 10000 + day.month * 100 + day.day) ^ 0x9E3779B9


def integer_in(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def validated_results(output, day_seed):
    """Validate the complete Node report before it becomes part of the archive.

    Each algorithm must run on the same five distinct seeds in the same order.
    The first seed is the one used for the player's challenge. Recompute each
    average from its validated runs and return the strategies in display order.
    """
    report = json.loads(output)
    if not isinstance(report, dict):
        raise ValueError("The simulator did not produce a report.")
    seeds = report.get("seeds")
    if (not isinstance(seeds, list) or len(seeds) != RUNS_PER_ALGORITHM or
            not all(integer_in(seed, 0, MAX_SEED) for seed in seeds) or
            seeds[0] != day_seed or len(set(seeds)) != len(seeds)):
        raise ValueError("The simulator returned an invalid seed set.")
    algorithms = report.get("algorithms")
    if not isinstance(algorithms, list) or len(algorithms) != len(ALGORITHMS):
        raise ValueError("The simulator returned an incomplete set of algorithms.")

    verified = {}
    for algorithm in algorithms:
        if not isinstance(algorithm, dict):
            raise ValueError("Invalid algorithm result.")
        name, runs = algorithm.get("id"), algorithm.get("runs")
        if name not in ALGORITHMS or name in verified or not isinstance(runs, list) or len(runs) != len(seeds):
            raise ValueError("Invalid algorithm ID or run count.")
        samples = []
        for seed, run in zip(seeds, runs):
            if not isinstance(run, dict):
                raise ValueError("Invalid strategy run.")
            score, moves, tile = run.get("score"), run.get("moves"), run.get("largestTile")
            # Bound integers to the JSON client's safe range and require the
            # largest tile to be a power of two, just like the board tiles.
            if (type(run.get("seed")) is not int or run["seed"] != seed or
                    not integer_in(score, 0, MAX_SAFE_INTEGER) or
                    not integer_in(moves, 1, MAX_SAFE_INTEGER) or
                    not integer_in(tile, 2, MAX_SAFE_INTEGER) or tile & (tile - 1)):
                raise ValueError("Invalid seed, score, move count or largest tile.")
            samples.append({"seed": seed, "score": score, "moves": moves, "largestTile": tile})
        average = sum(run["score"] for run in samples) / len(samples)
        reported_average = algorithm.get("averageScore")
        if type(reported_average) not in (int, float) or reported_average != average:
            raise ValueError("The simulator returned an incorrect average score.")
        verified[name] = {"id": name, "runs": samples, "averageScore": average}

    return {"seeds": seeds, "algorithms": [verified[name] for name in ALGORITHMS]}


class DailyChallenge:
    """Own the UTC scheduler, SQLite job leases and result archive."""

    def __init__(self, database, node=None):
        self.database = database
        self.node = shutil.which(str(node) if node is not None else "node")
        self.stopping = Event()
        self.worker = None
        with closing(self.connect()) as db, db:
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS daily_challenges (
                    day TEXT PRIMARY KEY NOT NULL,
                    lease_token TEXT,
                    lease_until REAL NOT NULL DEFAULT 0,
                    results_json TEXT
                )
                """
            )

    def connect(self):
        return sqlite3.connect(self.database)

    def start(self):
        """Start the scheduler when the Node executable is available."""
        if self.node is not None and self.worker is None:
            self.worker = Thread(target=self.run, name="sumshift-daily", daemon=True)
            self.worker.start()

    def close(self):
        # The same event wakes a sleeping scheduler and tells an active
        # simulation to stop before the server closes its sockets.
        self.stopping.set()
        if self.worker is not None:
            self.worker.join()

    def report(self, selected=None):
        """Return ready results, today's pending state, or unavailable data."""
        today = datetime.now(timezone.utc).date()
        selected = selected or today
        day = selected.isoformat()
        with closing(self.connect()) as db:
            # Read the archive dates and the selected result from one SQLite
            # snapshot. Only the chosen date needs to return its JSON payload.
            rows = db.execute(
                """
                SELECT day, CASE WHEN day = ? THEN results_json END
                FROM daily_challenges
                WHERE results_json IS NOT NULL
                ORDER BY day DESC
                """,
                (day,),
            ).fetchall()
        result = next((payload for saved_day, payload in rows if saved_day == day), None)
        report = {
            "date": day,
            "today": today.isoformat(),
            "seed": seed_for_date(selected),
            "dates": [saved_day for saved_day, _ in rows],
            "status": "pending" if self.node is not None and selected == today else "unavailable",
        }
        if result is not None:
            report.update(json.loads(result), status="ready")
        return report

    def run(self):
        # Check the current date on startup and after UTC midnight. Once that
        # date is complete, skip generation checks until the day rolls over.
        # Dates missed while the server was offline stay out of the archive.
        completed_day = None
        while not self.stopping.is_set():
            now = datetime.now(timezone.utc)
            day = now.date()
            if completed_day != day:
                try:
                    if self.generate(day):
                        completed_day = day
                except sqlite3.Error as error:
                    LOGGER.warning("Daily Challenge database error for %s: %s", day, error)
            midnight = now.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
            seconds = (midnight - datetime.now(timezone.utc)).total_seconds()
            # Retry incomplete work periodically and wake at the day boundary
            # even when the retry interval would extend past midnight.
            self.stopping.wait(max(0, min(CHECK_INTERVAL, seconds)))

    def generate(self, day):
        """Claim one date and publish its report if this worker still owns it."""
        day_key = day.isoformat()
        token = secrets.token_hex(16)
        now = time.time()
        with closing(self.connect()) as db, db:
            saved = db.execute("SELECT results_json FROM daily_challenges WHERE day = ?", (day_key,)).fetchone()
            if saved is not None and saved[0] is not None:
                return True
            # The conditional upsert arbitrates concurrent claims in SQLite.
            # Leaving this transaction before computing keeps the database
            # available for account saves while the subprocess runs.
            claim = db.execute(
                """
                INSERT INTO daily_challenges (day, lease_token, lease_until) VALUES (?, ?, ?)
                ON CONFLICT(day) DO UPDATE
                SET lease_token = excluded.lease_token, lease_until = excluded.lease_until
                WHERE daily_challenges.results_json IS NULL AND daily_challenges.lease_until <= ?
                """,
                (day_key, token, now + LEASE_SECONDS, now),
            )
            if claim.rowcount == 0:
                return False

        report = None
        try:
            report = self.simulate(seed_for_date(day))
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            LOGGER.warning("Daily Challenge simulation failed for %s: %s", day, error)

        # Delay a failed retry. A graceful shutdown releases the lease right
        # away, since a restarted server can safely take over the work.
        retry_at = 0 if report is not None or self.stopping.is_set() else time.time() + CHECK_INTERVAL
        payload = json.dumps(report, separators=(",", ":")) if report is not None else None
        with closing(self.connect()) as db, db:
            # The token guards this final write if an expired lease has been
            # reclaimed by another process while this worker was running.
            saved = db.execute(
                """
                UPDATE daily_challenges
                SET results_json = ?, lease_token = NULL, lease_until = ?
                WHERE day = ? AND lease_token = ?
                """,
                (payload, retry_at, day_key, token),
            )
            return report is not None and saved.rowcount == 1

    def simulate(self, seed):
        """Run the Node simulator for a seed and return a validated report."""
        command = [self.node, str(SIMULATOR), str(seed)]
        with subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ) as child:
            deadline = time.monotonic() + SIMULATION_TIMEOUT
            try:
                while not self.stopping.is_set():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(command, SIMULATION_TIMEOUT)
                    try:
                        # Drain both pipes and recheck shutdown between waits.
                        output, error_output = child.communicate(timeout=min(1, remaining))
                    except subprocess.TimeoutExpired:
                        continue
                    if child.returncode != 0:
                        message = error_output.strip() or f"Simulator exited with status {child.returncode}."
                        raise ValueError(message)
                    return validated_results(output, seed)
                return None
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate()
