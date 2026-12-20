import ctypes
import os
import signal
import subprocess
import sys
from pathlib import Path

PR_SET_CHILD_SUBREAPER = 36
WALL = 0x40000000  # Include clone children without SIGCHLD.


def interrupt(signum, frame):
    raise RuntimeError(f"observer test interrupted by signal {signum}")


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
try:
    subprocess.run(sys.argv[1:], start_new_session=True, check=True)
    extra = []
    while True:
        try:
            extra.append(os.waitpid(-1, WALL))
        except ChildProcessError:
            break
    print("outer ECHILD", extra)
    if len(extra) != 2 or any(status for _, status in extra):
        raise RuntimeError("expected only the two fault-case writers")
except BaseException:
    clean_up()
    raise
