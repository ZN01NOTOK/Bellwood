#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static void check(int ok) {
    if (!ok) _exit(88);
}

static void trap(int sig) {
    _exit(sig == SIGINT ? 42 : 43);
}

static int writer(void *arg) {
    char **argv = arg;
    alarm(20);
    int file = open(argv[3], O_APPEND | O_CREAT | O_WRONLY, 0600);
    check(file >= 0 && flock(file, LOCK_EX | LOCK_NB) == 0);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    check(s >= 0 && strlen(argv[2]) < sizeof addr.sun_path);
    strcpy(addr.sun_path, argv[2]);
    check(connect(s, (void *)&addr, sizeof addr) == 0);
    char c;
    while (read(s, &c, 1) == 1) {
        if (c == 'X') return 0;
        check(c == 'W' && dprintf(file, "writer %d\n", getpid()) > 0);
        if (argv[4]) {
            int tmp = open(argv[4], O_APPEND | O_CREAT | O_WRONLY, 0600);
            check(tmp >= 0 && dprintf(tmp, "writer %d\n", getpid()) > 0 && close(tmp) == 0);
        }
        check(dprintf(s, "%d %d %d %d\n", getpid(), getppid(), getsid(0), !environ || !environ[0]) > 0);
    }
    return 0;
}

static int orphan(void *arg) {
    char **argv = arg;
    check(setsid() > 0 && chdir("/") == 0 && close_range(0, ~0U, 0) == 0);
    if (!strcmp(argv[1], "clone")) {
        check(clearenv() == 0);
        return writer(arg);
    }
    char *args[] = {argv[0], "writer", argv[2], argv[3], argv[4], NULL};
    char *env[] = {NULL};
    execve(args[0], args, env);
    _exit(89);
}

static char stack[65536] __attribute__((aligned(16)));

int main(int argc, char **argv) {
    alarm(20);
    check(argc > 1);
    if (!strcmp(argv[1], "wait-exit")) {
        check(argc == 3);
        int fd = syscall(SYS_pidfd_open, atoi(argv[2]), 0);
        struct pollfd item = {fd, POLLIN, 0};
        check(fd >= 0 && poll(&item, 1, -1) == 1 && item.revents & POLLIN);
        return 0;
    }
    if (!strcmp(argv[1], "probe")) {
        int file = open(argv[2], O_WRONLY | O_APPEND);
        check(file >= 0);
        if (!flock(file, LOCK_EX | LOCK_NB)) return 0;
        check(errno == EWOULDBLOCK);
        return 1;
    }
    if (!strcmp(argv[1], "peer")) {
        struct ucred peer;
        socklen_t len = sizeof peer;
        check(!getsockopt(3, SOL_SOCKET, SO_PEERCRED, &peer, &len));
        check(fcntl(3, F_SETFL, O_NONBLOCK) == 0);
        close(3);
        int fd = syscall(SYS_pidfd_open, peer.pid, 0);
        struct pollfd item = {fd, POLLIN, 0};
        check(fd >= 0 && poll(&item, 1, 0) == 0 && dprintf(1, "%d\n", peer.pid) > 0);
        check(poll(&item, 1, -1) == 1 && item.revents & POLLIN);
        return 0;
    }
    if (getenv("HOOK_ACTOR")) {
        char cwd[4096];
        check(getcwd(cwd, sizeof cwd) && !strcmp(cwd, getenv("CHECKOUT")));
        char *args[] = {getenv("HOOK_ACTOR"), "fork", getenv("SOCK"), getenv("FILE"), NULL};
        execve(args[0], args, (char *[]){NULL});
        _exit(89);
    }
    if (!strcmp(argv[1], "writer")) return writer(argv);
    for (int i = 3; i <= 10; i++) check(fcntl(i, F_GETFD) == -1 && errno == EBADF);
    if (!strcmp(argv[1], "stdio")) {
        char buf[4096];
        ssize_t n;
        while ((n = read(0, buf, sizeof buf)) > 0)
            check(write(1, buf, n) == n && write(2, buf, n) == n);
        return n == 0 ? 37 : 85;
    }
    if (!strcmp(argv[1], "clone")) {
        check(clone(orphan, stack + sizeof stack, CLONE_PARENT, argv) > 0);
        return 0;
    }
    if (!strcmp(argv[1], "fork") || !strcmp(argv[1], "wrapped")) {
        pid_t first = fork();
        check(first >= 0);
        if (first == 0) {
            check(setsid() > 0);
            pid_t next = fork();
            check(next >= 0);
            if (next == 0) orphan(argv);
            _exit(0);
        }
        int status;
        check(waitpid(first, &status, 0) == first && status == 0);
        if (!strcmp(argv[1], "fork")) return 0;
    }
    if (!strcmp(argv[1], "group")) {
        pid_t member = fork();
        check(member >= 0);
        if (!member) {
            alarm(20);
            signal(SIGTERM, SIG_IGN);
            check(write(1, "ready\n", 6) == 6);
            for (;;) pause();
        }
        for (;;) pause();
    }
    if (!strcmp(argv[1], "trap") || !strcmp(argv[1], "wrapped")) {
        signal(SIGINT, trap);
        signal(SIGTERM, trap);
    }
    check(write(1, "ready\n", 6) == 6);
    char c;
    return read(0, &c, 1) == 1 ? 0 : 86;
}
