#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

enum { CONTROL = 3, RECEIPTS = 4, MAX_ENV = 2 * 1024 * 1024, MAX_KEYS = 16384, MAX_FRAME = 256 };
static const char *ticket;
static pid_t leader;
static int handle;
static int session;
static int sandbox;
static int cleanup;

static int send_to(int fd, int sig) {
    return syscall(SYS_pidfd_send_signal, fd, sig, NULL, 0);
}

static int enable_reaping(void) {
    int enabled = 0;
    if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) ||
        prctl(PR_GET_CHILD_SUBREAPER, &enabled, 0, 0, 0) || enabled != 1) return -1;
    return 0;
}

static int read_exact(int fd, void *dst, size_t size) {
    char *p = dst;
    while (size) {
        ssize_t n = read(fd, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += n;
        size -= n;
    }
    return 0;
}

static int admit(char ***env) {
    char header[MAX_FRAME], expected[MAX_FRAME];
    size_t n = 0;
    do {
        if (n >= sizeof header - 1 || read_exact(CONTROL, &header[n], 1) || !header[n]) return -1;
    } while (header[n++] != '\n');
    header[n] = 0;
    snprintf(expected, sizeof expected, "1 %s cancel\n", ticket);
    if (!strcmp(header, expected)) return 0;
    snprintf(expected, sizeof expected, "1 %s go ", ticket);
    if (strncmp(header, expected, strlen(expected))) return -1;
    char *end;
    long bytes = strtol(header + strlen(expected), &end, 10);
    if (bytes < 0 || bytes > MAX_ENV || strcmp(end, "\n")) return -1;
    snprintf(expected, sizeof expected, "1 %s go %ld\n", ticket, bytes);
    if (strcmp(header, expected)) return -1;
    char *data = bytes ? malloc(bytes) : NULL;
    if (bytes && (!data || read_exact(CONTROL, data, bytes) || data[bytes-1])) return -1;
    size_t count = 0;
    for (long i = 0; i < bytes; i++) if (!data[i]) count++;
    if (count > MAX_KEYS) return -1;
    *env = calloc(count + 1, sizeof(char *));
    if (!*env) return -1;
    for (size_t i = 0; i < count; i++) {
        if (*data == '=' || !strchr(data, '=')) return -1;
        (*env)[i] = data;
        data += strlen(data) + 1;
    }
    return 1;
}

static void target(int gate, int errors, char **argv, char **env) {
    close(CONTROL);
    close(RECEIPTS);
    char go;
    if (read_exact(gate, &go, 1) || go != 'G') _exit(126);
    close(gate);
    sigset_t mask;
    sigemptyset(&mask);
    if (!sigprocmask(SIG_SETMASK, &mask, NULL) && signal(SIGPIPE, SIG_DFL) != SIG_ERR &&
        signal(SIGCHLD, SIG_DFL) != SIG_ERR && (!session || setsid() > 0) && !chdir(argv[4])) {
        environ = env;
        execvp(argv[5], argv + 5);
    }
    int err = errno;
    (void)!write(errors, &err, sizeof err);
    _exit(127);
}

static int launch(char **argv, char **env) {
    int gate[2], errors[2];
    if (pipe2(gate, O_CLOEXEC) || pipe2(errors, O_CLOEXEC)) return -1;
    leader = fork();
    if (leader < 0) return -1;
    if (!leader) {
        close(gate[1]);
        close(errors[0]);
        target(gate[0], errors[1], argv, env);
    }
    close(gate[0]);
    close(errors[1]);
    free(env[0]);
    free(env);
    close(0);
    close(1);
    close(2);
    handle = syscall(SYS_pidfd_open, leader, 0);
    int ok = handle >= 0 && !send_to(handle, 0) && write(gate[1], "G", 1) == 1;
    close(gate[1]);
    if (!ok) {
        (void)waitpid(leader, NULL, 0);
        return -1;
    }
    return errors[0];
}

static int inner_cli(pid_t pid) {
    char path[64], line[256];
    snprintf(path, sizeof path, "/proc/%d/status", pid);
    FILE *status = fopen(path, "re");
    if (!status) return 0;
    int valid = 0;
    while (fgets(line, sizeof line, status)) {
        if (strncmp(line, "NSpid:", 6)) continue;
        const char *last = strrchr(line, '\t');
        valid = last && !strcmp(last, "\t2\n");
        break;
    }
    fclose(status);
    return valid;
}

static int deliver(int sig, pid_t inner) {
    if (!leader) return 0;
    if (sig == SIGKILL && session && getsid(leader) == leader)
        return kill(-leader, SIGKILL);
    if (!sandbox || sig == SIGKILL) return send_to(handle, sig);
    if (inner <= 1 || inner == leader) return -1;
    int fd = syscall(SYS_pidfd_open, inner, 0);
    if (fd < 0) return -1;
    // A live setsid leader pins its private session while the candidate is checked.
    int ok = getsid(inner) == leader && inner_cli(inner) && send_to(fd, sig) == 0;
    close(fd);
    return ok ? 0 : -1;
}

static unsigned char input[5];
static size_t used;

static int command(void) {
    ssize_t n = recv(CONTROL, input + used, sizeof input - used, MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return 0;
    if (n <= 0) return -1;
    used += n;
    if (used < sizeof input) return 0;
    used = 0;
    int sig = input[0] == 'i' ? SIGINT : input[0] == 't' ? SIGTERM : input[0] == 'k' ? SIGKILL : 0;
    uint32_t inner;
    memcpy(&inner, input + 1, sizeof inner);
    if (inner && (!sandbox || sig == SIGKILL)) return -1;
    errno = 0;
    return sig && (!deliver(sig, ntohl(inner)) || errno == ESRCH) ? 0 : -1;
}

static int report_start(int errors) {
    int err;
    ssize_t n;
    do n = read(errors, &err, sizeof err); while (n < 0 && errno == EINTR);
    close(errors);
    if (!n) return dprintf(RECEIPTS, "1 %s started %d\n", ticket, leader) > 0 ? 1 : -1;
    if (n != sizeof err || err <= 0) return -1;
    return dprintf(RECEIPTS, "1 %s failed %d\n", ticket, err) > 0 ? 0 : -1;
}

static int reap(int started, int *lost) {
    for (;;) {
        siginfo_t info = {0};
        if (waitid(P_ALL, 0, &info, __WALL | WNOHANG | WNOWAIT | WEXITED)) {
            if (errno == EINTR) continue;
            return errno == ECHILD && !leader ? 1 : -1;
        }
        if (!info.si_pid) return 0;
        // WNOWAIT keeps the private session leader's PID reserved until group cleanup.
        if (cleanup && info.si_pid == leader && getsid(leader) == leader &&
            kill(-leader, SIGKILL) && errno != ESRCH) *lost = 1;
        int status;
        pid_t pid = waitpid(info.si_pid, &status, __WALL);
        if (pid < 0 && errno == EINTR) continue;
        if (pid < 0) return -1;
        if (pid != leader || (!WIFEXITED(status) && !WIFSIGNALED(status))) continue;
        leader = 0;
        close(handle);
        if (started && !*lost && dprintf(RECEIPTS, "1 %s main %d\n", ticket, status) < 0) *lost = 1;
    }
}

static void wake(int sig) { (void)sig; }

static int observe(int errors) {
    sigset_t mask;
    sigemptyset(&mask);
    int lost = 0, started = 0, control = CONTROL;
    for (;;) {
        if (errors < 0) {
            int state = reap(started, &lost);
            if (state < 0) return 95;
            if (state > 0) return !lost && !used && dprintf(RECEIPTS, "1 %s empty\n", ticket) > 0 ? 0 : 96;
        }
        if (lost && control >= 0) {
            close(control);
            close(RECEIPTS);
            control = -1;
        }
        struct pollfd fds[] = {{control, POLLIN, 0}, {errors, POLLIN, 0}};
        // Clone children may have no SIGCHLD. Only ECHILD proves completion.
        struct timespec retry = {.tv_nsec = 500000000};
        int n = ppoll(fds, 2, &retry, &mask);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return 97;
        if (fds[0].revents && command()) lost = 1;
        if (fds[1].revents) {
            started = report_start(errors);
            errors = -1;
            if (started < 0) lost = 1;
        }
    }
}

int main(int argc, char **argv) {
    if (argc < 6 || !*argv[1] || strlen(argv[1]) > 192 || close_range(5, ~0U, 0)) return 90;
    ticket = argv[1];
    sandbox = !strcmp(argv[2], "bwrap");
    session = sandbox || !strcmp(argv[2], "session");
    if (!session && strcmp(argv[2], "inherit")) return 90;
    cleanup = session && !strcmp(argv[3], "cleanup");
    if (!cleanup && strcmp(argv[3], "wait")) return 90;
    if (enable_reaping() < 0) return 91;
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGCHLD);
    if (signal(SIGCHLD, wake) == SIG_ERR || signal(SIGPIPE, SIG_IGN) == SIG_ERR ||
        sigprocmask(SIG_BLOCK, &mask, NULL)) return 92;
    int probe = syscall(SYS_pidfd_open, getpid(), 0);
    if (probe < 0 || send_to(probe, 0)) return 92;
    close(probe);
    siginfo_t info = {0};
    if (waitid(P_ALL, 0, &info, __WALL | WNOHANG | WNOWAIT | WEXITED) != -1 || errno != ECHILD ||
        waitpid(-1, NULL, __WALL | WNOHANG) != -1 || errno != ECHILD) return 92;
    if (dprintf(RECEIPTS, "1 %s ready\n", ticket) < 0) return 93;
    char **env = NULL;
    int go = admit(&env);
    if (go < 0) return 93;
    if (!go) return dprintf(RECEIPTS, "1 %s cancelled\n", ticket) > 0 ? 0 : 93;
    int errors = launch(argv, env);
    return errors < 0 ? 94 : observe(errors);
}
