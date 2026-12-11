"""Disposable, socket-only PostgreSQL harness for independent SQL test suites.

PG_MAJOR selects 16 or 17; PG_BINDIR selects that local installation's binaries.
No existing database, database URL, application code, or provider is used.
The caller supplies synthetic fixtures through run_suite; all subprocesses use
a sanitized environment and the new cluster is stopped and removed afterward.
"""

from pathlib import Path
import os
import subprocess
import tempfile


MAJOR = os.environ.get("PG_MAJOR", "16")
BIN = Path(os.environ.get("PG_BINDIR", f"/opt/homebrew/opt/postgresql@{MAJOR}/bin"))
ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C"}
RESULTS = []
PSQL = []


def run(command, **kwargs):
    return subprocess.run(
        [str(arg) for arg in command], text=True, capture_output=True,
        timeout=30, env=ENV, **kwargs,
    )


def sql(statement, check=True):
    if not PSQL:
        raise RuntimeError("SQL requires an active disposable test suite")
    result = run(PSQL, input=statement)
    if check and result.returncode:
        # Prefer the actual SQL error over an earlier harmless transaction notice.
        lines = result.stderr.splitlines()
        detail = next((line for line in lines if "ERROR:" in line or "FATAL:" in line), lines[0] if lines else "PostgreSQL command failed")
        raise AssertionError(detail)
    return result


def query(statement):
    return sql(statement).stdout.strip()


def record(name, passed):
    RESULTS.append((name, bool(passed)))
    print(f"{'PASS' if passed else 'FAIL'} {name}", flush=True)
    if not passed:
        raise AssertionError(name)


def run_suite(exercise):
    global PSQL
    if MAJOR not in {"16", "17"}:
        raise SystemExit("PG_MAJOR must be 16 or 17.")
    for binary in ["initdb", "pg_ctl", "psql", "postgres"]:
        if not (BIN / binary).is_file():
            raise SystemExit(f"Missing {binary}; set PG_BINDIR to PostgreSQL {MAJOR}'s bin directory.")
    version = run([BIN / "postgres", "--version"]).stdout
    if f"PostgreSQL) {MAJOR}." not in version:
        raise SystemExit(f"This gate expects PostgreSQL {MAJOR}; PG_BINDIR points to a different major.")
    print(version.strip(), flush=True)
    RESULTS.clear()
    with tempfile.TemporaryDirectory(prefix=f"sql-fixture-pg{MAJOR}-") as scratch:
        scratch = Path(scratch)
        database = scratch / "data"
        socket = scratch / "socket"
        socket.mkdir()
        initialized = run([BIN / "initdb", "-D", database, "-U", "postgres", "--no-locale", "-E", "UTF8", "-A", "trust"])
        if initialized.returncode:
            raise SystemExit(initialized.stderr.splitlines()[0])
        try:
            started = run([BIN / "pg_ctl", "-D", database, "-l", scratch / "server.log", "-o", f"-k {socket} -h '' -p 55439", "-w", "start"])
            if started.returncode:
                raise SystemExit("Isolated PostgreSQL cluster could not start.")
            PSQL = [BIN / "psql", "-X", "-q", "-A", "-t", "-h", socket, "-p", "55439", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"]
            if int(query("SHOW server_version_num;")) // 10000 != int(MAJOR):
                raise AssertionError("Scratch server major does not match the requested gate.")
            if query("SHOW listen_addresses;") != "":
                raise AssertionError("Scratch server must not listen on TCP.")
            exercise()
        finally:
            PSQL = []
            # Also clean up a server that started before pg_ctl reported failure.
            if (database / "postmaster.pid").exists():
                stopped = run([BIN / "pg_ctl", "-D", database, "-m", "immediate", "-w", "stop"])
                if stopped.returncode:
                    raise SystemExit("Isolated PostgreSQL cluster did not stop cleanly.")
