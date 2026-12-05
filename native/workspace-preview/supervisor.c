// Local A-slice supervisor prototype. This is a native-only entry, NOT a Core RPC.
// The future Desk launcher supplies a compiled, pinned helper in its private directory.
// The entire argument is from that trusted launcher; no renderer-controlled path/command.
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <sys/stat.h>

#ifndef PREVIEW_FOOTPRINT_LIMIT
#define PREVIEW_FOOTPRINT_LIMIT (256ULL * 1024 * 1024)
#endif
static volatile sig_atomic_t interrupted;
static void handle_signal(int sig) { (void)sig; interrupted = 1; }
static uint64_t now_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t)) return UINT64_MAX;
    return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}
static bool safe_path(const char *p) {
    // Profile literal only; require a fixed canonical path without profile syntax.
    if (!p || p[0] != '/' || strlen(p) > 1024) return false;
    for (const unsigned char *c = (const unsigned char *)p; *c; ++c)
        if (*c < 32 || *c == 127 || *c == '"' || *c == '\\') return false;
    struct stat st;
    char canonical[PATH_MAX];
    return realpath(p, canonical) && !strcmp(p, canonical) && !lstat(p, &st)
        && S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_uid == getuid() && !(st.st_mode & 0222);
}
static void close_fd(int *fd) { if (*fd >= 0) { close(*fd); *fd = -1; } }
static bool nonblock(int fd) { return fcntl(fd, F_SETFL, O_NONBLOCK) != -1; }
static bool bounded_read(int fd, unsigned char *buf, size_t cap, size_t *len, uint64_t deadline) {
    while (*len < cap && !interrupted) {
        if (now_ms() >= deadline) return false;
        struct pollfd p = { fd, POLLIN, 0 };
        int r = poll(&p, 1, 20);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return false;
        if (!r) continue;
        ssize_t n = read(fd, buf + *len, cap - *len);
        if (n == 0) return true;
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n < 0) return false;
        *len += (size_t)n;
    }
    return false;
}
int main(int argc, char **argv) {
    if (argc != 3 || !safe_path(argv[1])) return 1;
    bool md = !strcmp(argv[2], "md"), csv = !strcmp(argv[2], "csv");
    if (!md && !csv) return 1;
    size_t input_cap = md ? 1000000 : 5000000, output_cap = md ? 8*1024*1024 : 1024*1024;
    uint64_t start = now_ms();
    if (start == UINT64_MAX) return 1;
    uint64_t deadline = start + 3000;
    signal(SIGPIPE, SIG_IGN);
    struct sigaction action = {0};
    action.sa_handler = handle_signal; sigemptyset(&action.sa_mask);
    if (sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL)) return 1;
    // Two-way start gate: parent gets readiness only after signal handlers are
    // installed; no helper can spawn before the parent sends the explicit G.
    if (!nonblock(STDIN_FILENO) || write(STDOUT_FILENO, "R", 1) != 1) return 1;
    unsigned char go = 0;
    while (!interrupted && now_ms() < deadline) {
        struct pollfd p = { STDIN_FILENO, POLLIN, 0 };
        int ready = poll(&p, 1, 20);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) return 1;
        if (!ready) continue;
        ssize_t n = read(STDIN_FILENO, &go, 1);
        if (n < 0 && (errno == EAGAIN || errno == EINTR)) continue;
        if (n != 1 || go != 'G') return 1;
        break;
    }
    if (go != 'G' || interrupted || now_ms() >= deadline) return 1;
    unsigned char *input = malloc(input_cap + 1), *output = malloc(output_cap + 1);
    size_t in_len = 0, out_len = 0, sent = 0;
    if (!input || !output || !nonblock(STDIN_FILENO)
        || !bounded_read(STDIN_FILENO, input, input_cap + 1, &in_len, deadline) || in_len > input_cap) {
        free(input); free(output); return 1;
    }
    // No directory/subpath grant; the literal slash is needed by dyld as in workspace-search-scanner.
    char profile[4096];
    int profile_len = snprintf(profile, sizeof(profile),
        "(version 1)\n(deny default)\n"
        "(allow process-exec file-map-executable (literal \"%s\"))\n"
        "(allow file-read-data file-read-metadata (literal \"/\" \"%s\"))\n",
        argv[1], argv[1]);
    if (profile_len < 0 || (size_t)profile_len >= sizeof(profile)) { free(input); free(output); return 1; }
    int inp[2] = {-1,-1}, outp[2] = {-1,-1}, rc = 1;
    pid_t child = -1;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    bool fa_ready = false, attr_ready = false, reaped = false, success = false;
    if (pipe(inp) || pipe(outp)) goto done;
    if (posix_spawn_file_actions_init(&fa)) goto done;
    fa_ready = true;
    if (posix_spawnattr_init(&attr)) goto done;
    attr_ready = true;
    // CLOEXEC_DEFAULT on Darwin closes all descriptors not explicitly assigned.
    if (posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT)
        || posix_spawn_file_actions_adddup2(&fa, inp[0], STDIN_FILENO)
        || posix_spawn_file_actions_adddup2(&fa, outp[1], STDOUT_FILENO)
        || posix_spawn_file_actions_addopen(&fa, STDERR_FILENO, "/dev/null", O_WRONLY, 0)
        || posix_spawn_file_actions_addchdir_np(&fa, "/")) goto done;
    char *args[] = { "/usr/bin/sandbox-exec", "-p", profile, argv[1], argv[2], NULL };
    char *empty_env[] = { NULL };
    if (interrupted || now_ms() >= deadline || posix_spawn(&child, args[0], &fa, &attr, args, empty_env)) {
        child = -1; goto done;
    }
    close_fd(&inp[0]); close_fd(&outp[1]);
    if (!nonblock(inp[1]) || !nonblock(outp[0])) goto done;
    while (!interrupted && now_ms() < deadline) {
        if (!reaped) {
            int status = 0;
            pid_t waited = waitpid(child, &status, WNOHANG);
            if (waited == child) { reaped = true; success = WIFEXITED(status) && WEXITSTATUS(status) == 0; }
            else if (waited < 0 && errno != EINTR) goto done;
            else if (waited == 0) {
                struct rusage_info_v2 usage;
                if (proc_pid_rusage(child, RUSAGE_INFO_V2, (rusage_info_t *)&usage) != 0) {
                    // A just-exited child may disappear between waitpid and proc_pid_rusage.
                    waited = waitpid(child, &status, WNOHANG);
                    if (waited != child) goto done;
                    reaped = true; success = WIFEXITED(status) && WEXITSTATUS(status) == 0;
                } else if (usage.ri_phys_footprint > PREVIEW_FOOTPRINT_LIMIT) goto done;
            }
        }
        if (reaped && !success) goto done;
        if (sent == in_len) close_fd(&inp[1]);
        if (reaped && outp[0] < 0) {
            if (sent == in_len && out_len > 0 && out_len <= output_cap && now_ms() < deadline) rc = 0;
            break;
        }
        struct pollfd fds[2] = {{inp[1], POLLOUT, 0}, {outp[0], POLLIN, 0}};
        int ready = poll(fds, 2, 20);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) goto done;
        if (inp[1] >= 0 && fds[0].revents) {
            ssize_t n = write(inp[1], input + sent, in_len - sent);
            if (n > 0) sent += (size_t)n;
            else if (n < 0 && errno != EINTR && errno != EAGAIN) goto done;
        }
        if (outp[0] >= 0 && fds[1].revents) {
            ssize_t n = read(outp[0], output + out_len, output_cap + 1 - out_len);
            if (n > 0) { out_len += (size_t)n; if (out_len > output_cap) goto done; }
            else if (n == 0) close_fd(&outp[0]);
            else if (errno != EINTR && errno != EAGAIN) goto done;
        }
    }
done:
    close_fd(&inp[0]); close_fd(&inp[1]); close_fd(&outp[0]); close_fd(&outp[1]);
    if (child > 0 && !reaped) {
        (void)kill(child, SIGKILL);
        int status;
        pid_t waited;
        do { waited = waitpid(child, &status, 0); } while (waited < 0 && errno == EINTR);
        // Never accept output from a child we could not reap.
        rc = waited == child ? 1 : 74;
    }
    if (attr_ready) posix_spawnattr_destroy(&attr);
    if (fa_ready) posix_spawn_file_actions_destroy(&fa);
    // This is still untrusted helper output: next layer must strictly decode and reserialize.
    if (rc == 0 && !interrupted && now_ms() < deadline && nonblock(STDOUT_FILENO)) {
        size_t delivered = 0;
        while (delivered < out_len && !interrupted && now_ms() < deadline) {
            struct pollfd p = { STDOUT_FILENO, POLLOUT, 0 };
            int ready = poll(&p, 1, 20);
            if (ready < 0 && errno == EINTR) continue;
            if (ready < 0) break;
            if (!ready) continue;
            ssize_t n = write(STDOUT_FILENO, output + delivered, out_len - delivered);
            if (n > 0) delivered += (size_t)n;
            else if (n < 0 && errno != EINTR && errno != EAGAIN) break;
        }
        if (delivered != out_len || interrupted || now_ms() >= deadline) rc = 1;
    } else if (rc != 74) rc = 1;
    free(input); free(output);
    return rc;
}
