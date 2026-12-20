import ctypes
import json
import os
import signal
import subprocess
import sys
from pathlib import Path

PR_SET_CHILD_SUBREAPER = 36
WALL = 0x40000000  # Include clone children without SIGCHLD.


def interrupt(signum, frame):
    raise RuntimeError(f"observer test interrupted by signal {signum}")


def collect(stage):
    results = []
    while True:
        try:
            child = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT | WALL)
        except ChildProcessError:
            print(stage, "ECHILD", results, flush=True)
            return results
        pid = child.si_pid
        name = Path(f"/proc/{pid}/comm").read_bytes().strip()
        role = name.decode() if name in (b"git", b"actor", b"observe", b"bwrap", b"sh") else "other"
        sid = os.getsid(pid)
        print(stage, "adopted", pid, role, "session", sid)
        result = os.waitpid(pid, WALL)
        results.append((*result, role, sid) if stage == "probe" else result)


def prepare_repository():
    cwd = Path.cwd()
    if cwd.parent != Path("/tmp") or not cwd.name.startswith("observe.") or not Path("actor").is_file():
        raise RuntimeError("expected a temporary observer fixture")
    subprocess.run(["git", "init", "-q"], check=True)
    if collect("git init"):
        raise RuntimeError("unexpected child from git init")
    subprocess.run([
        "git", "-c", "user.name=Lab", "-c", "user.email=test@example.invalid",
        "-c", "maintenance.auto=false", "commit", "-q", "--allow-empty", "-m", "lab",
    ], check=True)
    if collect("git commit"):
        raise RuntimeError("unexpected child from git commit")


def clean_up():
    signal.alarm(10)
    while True:
        # This single-threaded reaper pins its direct children until waitpid.
        for pid in Path("/proc/thread-self/children").read_text().split():
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            print("cleanup", os.waitpid(-1, WALL))
        except ChildProcessError:
            break


if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0):
    raise RuntimeError("cannot adopt synthetic orphans")
signal.signal(signal.SIGTERM, interrupt)
signal.signal(signal.SIGALRM, interrupt)
signal.alarm(90)
exit_code = 0
try:
    if sys.argv[1] == "probe":
        args = sys.argv[3:]
        with subprocess.Popen(["/bin/sh", "-c", 'exec bwrap "$@"', "probe", *args], start_new_session=True) as probe:
            exit_code = probe.wait()
        children = collect("probe")
        Path(sys.argv[2]).write_text(json.dumps({"args": args, "session": probe.pid, "exit": exit_code, "children": children}))
    elif sys.argv[1] == "dispatch":
        subprocess.run(sys.argv[2:], start_new_session=True, check=True)
        if collect("dispatch"):
            raise RuntimeError("unexpected child from dispatch")
    else:
        prepare_repository()
        subprocess.run(sys.argv[1:], start_new_session=True, check=True)
        # The socket peer and each recorded writer PID were matched while the writer held its lock.
        writers = {kind: int(Path(f"{kind}.file").read_text().removeprefix("writer "))
                   for kind in ("negative", "kill")}
        actual = collect("outer")
        if len(set(writers.values())) != 2 or sorted(actual) != sorted((pid, 0) for pid in writers.values()):
            raise RuntimeError(f"expected only successful exits from {writers}")
except BaseException:
    clean_up()
    raise
sys.exit(exit_code)
