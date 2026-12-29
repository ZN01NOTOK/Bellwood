import ctypes
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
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


def clean_up(owned=False):
    signal.alarm(10)
    killed = 0
    while True:
        # This single-threaded reaper pins its direct children until waitpid.
        for pid in Path("/proc/thread-self/children").read_text().split():
            try:
                if owned:
                    fd = os.pidfd_open(int(pid))
                    try:
                        if os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOWAIT | os.WNOHANG | WALL) is None:
                            signal.pidfd_send_signal(fd, signal.SIGKILL)
                            killed += 1
                    finally:
                        os.close(fd)
                else:
                    os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            child = os.waitpid(-1, WALL | (os.WNOHANG if owned else 0))
            if child[0] and not owned:
                print("cleanup", child)
        except ChildProcessError:
            return killed


def offline():
    timeout, grace = (int(ms) / 1000 for ms in sys.argv[2:4])
    Path("/proc/thread-self/children").read_text()
    os.close(os.pidfd_open(os.getpid()))
    home = tempfile.mkdtemp(prefix="ah-offline-", dir="/tmp")
    try:
        payload = sys.stdin.buffer.readline()
        if not payload:
            raise RuntimeError("missing trial input")
        trial = subprocess.Popen(sys.argv[4:], start_new_session=True, stdin=subprocess.PIPE,
                                 env={"PATH": os.environ["PATH"], "HOME": home, "TMPDIR": home})
        with trial.stdin:
            trial.stdin.write(payload)
        fd = os.pidfd_open(trial.pid)
        try:
            ready, _, _ = select.select([fd, sys.stdin], [], [], timeout)
            if fd not in ready:
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                select.select([fd], [], [], grace)
                raise RuntimeError("cancelled" if ready else "timeout")
            if trial.wait():
                raise RuntimeError(f"trial exited {trial.returncode}")
        finally:
            os.close(fd)
    finally:
        killed = clean_up(owned=True)
        shutil.rmtree(home)
    if killed:
        raise RuntimeError("live descendants after trial success")


if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0):
    raise RuntimeError("cannot adopt synthetic orphans")
signal.signal(signal.SIGTERM, interrupt)
signal.signal(signal.SIGALRM, interrupt)
if sys.argv[1] == "offline":
    offline()
    sys.exit(0)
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
