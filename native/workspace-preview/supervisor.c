// G3 native-only supervisor, NOT a Core RPC.
// The trusted Desk launcher supplies the worker, a private readiness socket and (local mode) its pinned CDHash.
// The entire argument is from that trusted launcher; no renderer-controlled path/command.
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <sys/stat.h>

#if defined(HARA_PREVIEW_LOCAL_B) == defined(HARA_PREVIEW_DISTRIBUTION_A)
#error "select exactly one native preview signing mode at compile time"
#endif
#if defined(HARA_PREVIEW_DISTRIBUTION_A) && (!defined(HARA_PREVIEW_SUPERVISOR_IDENTIFIER) || !defined(HARA_PREVIEW_WORKER_IDENTIFIER))
#error "distribution requires trusted per-build identifiers for both roles"
#endif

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
        && S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_uid == getuid() && (st.st_mode & 07777) == 0555;
}
// Verification objects are native-owned. A parse failure is not an empty entitlement set.
static bool minimal_signature(SecStaticCodeRef code, bool local) {
    CFDictionaryRef info = NULL;
    bool ok = false;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess || !info) goto done;
    CFTypeRef flags = CFDictionaryGetValue(info, kSecCodeInfoFlags);
    CFTypeRef entitlements = CFDictionaryGetValue(info, kSecCodeInfoEntitlementsDict);
    CFTypeRef raw = CFDictionaryGetValue(info, kSecCodeInfoEntitlements);
    CFTypeRef identifier = CFDictionaryGetValue(info, kSecCodeInfoIdentifier);
    int32_t bits = 0;
    if (!flags || CFGetTypeID(flags) != CFNumberGetTypeID()
        || !CFNumberGetValue((CFNumberRef)flags, kCFNumberSInt32Type, &bits)
        || !identifier || CFGetTypeID(identifier) != CFStringGetTypeID()
        || CFStringGetLength((CFStringRef)identifier) == 0
        || !(bits & kSecCodeSignatureRuntime)
        || !!(bits & kSecCodeSignatureAdhoc) != local) goto done;
    if (entitlements) {
        if (CFGetTypeID(entitlements) != CFDictionaryGetTypeID()
            || CFDictionaryGetCount((CFDictionaryRef)entitlements) != 0) goto done;
    } else if (raw) goto done; // an entitlement blob without a parsed dictionary is not empty
    if (local && CFDictionaryContainsKey(info, kSecCodeInfoTeamIdentifier)) goto done;
    ok = true;
done:
    if (info) CFRelease(info);
    return ok;
}
static SecRequirementRef requirement(const char *text) {
    CFStringRef string = CFStringCreateWithCString(NULL, text, kCFStringEncodingASCII);
    SecRequirementRef result = NULL;
    if (!string) return NULL;
    OSStatus status = SecRequirementCreateWithString(string, kSecCSDefaultFlags, &result);
    CFRelease(string);
    if (status != errSecSuccess) { if (result) CFRelease(result); return NULL; }
    return result;
}
#ifdef HARA_PREVIEW_LOCAL_B
static SecRequirementRef worker_requirement(const char *hash) {
    if (!hash || strlen(hash) != 40) return NULL;
    for (const char *c = hash; *c; ++c)
        if (!(*c >= '0' && *c <= '9') && !(*c >= 'a' && *c <= 'f')) return NULL;
    char text[64];
    if (snprintf(text, sizeof(text), "cdhash H\"%s\"", hash) != 50) return NULL;
    return requirement(text);
}
#else
static bool valid_identifier(const char *id, const char *role_prefix) {
    size_t n = strlen(id), base = strlen(role_prefix);
    if (n <= base || n > 180 || strncmp(id, role_prefix, base)) return false;
    for (const unsigned char *c = (const unsigned char *)id + base; *c; ++c)
        if (!(*c >= 'a' && *c <= 'z') && !(*c >= '0' && *c <= '9') && *c != '-' && *c != '.') return false;
    return true;
}
static SecRequirementRef developer_requirement(const char *team, const char *identifier) {
    char text[768];
    int n = snprintf(text, sizeof(text),
        "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
        "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
        "and certificate leaf[subject.OU] = \"%s\" and identifier \"%s\"", team, identifier);
    if (n < 0 || (size_t)n >= sizeof(text)) return NULL;
    return requirement(text);
}
static SecRequirementRef worker_requirement(void) {
    const char *own = HARA_PREVIEW_SUPERVISOR_IDENTIFIER;
    const char *worker = HARA_PREVIEW_WORKER_IDENTIFIER;
    if (!valid_identifier(own, "com.nanhara.hara.preview.supervisor.")
        || !valid_identifier(worker, "com.nanhara.hara.preview.worker.")
        || strcmp(own + strlen("com.nanhara.hara.preview.supervisor."),
                  worker + strlen("com.nanhara.hara.preview.worker."))) return NULL;
    SecCodeRef self = NULL;
    CFDictionaryRef info = NULL;
    SecRequirementRef self_requirement = NULL, result = NULL;
    char team[11];
    if (SecCodeCopySelf(kSecCSDefaultFlags, &self) != errSecSuccess
        || SecCodeCheckValidity(self, kSecCSDefaultFlags, NULL) != errSecSuccess
        || !minimal_signature(self, false)
        || SecCodeCopySigningInformation(self, kSecCSSigningInformation, &info) != errSecSuccess || !info) goto done;
    CFTypeRef value = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
    if (!value || CFGetTypeID(value) != CFStringGetTypeID()
        || !CFStringGetCString((CFStringRef)value, team, sizeof(team), kCFStringEncodingASCII)
        || strlen(team) != 10) goto done;
    for (const char *c = team; *c; ++c)
        if (!(*c >= 'A' && *c <= 'Z') && !(*c >= '0' && *c <= '9')) goto done;
    self_requirement = developer_requirement(team, own);
    if (!self_requirement || SecCodeCheckValidity(self, kSecCSDefaultFlags, self_requirement) != errSecSuccess) goto done;
    result = developer_requirement(team, worker);
done:
    if (self_requirement) CFRelease(self_requirement);
    if (info) CFRelease(info);
    if (self) CFRelease(self);
    return result;
}
#endif
static bool verified_worker(const char *path, SecRequirementRef expected) {
    struct stat before, after;
    if (!expected || !safe_path(path) || lstat(path, &before)) return false;
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, strlen(path), false);
    SecStaticCodeRef code = NULL;
    bool ok = false;
    if (!url) return false;
    if (SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code) == errSecSuccess && code
        && SecStaticCodeCheckValidityWithErrors(code, kSecCSStrictValidate | kSecCSCheckAllArchitectures,
                                               expected, NULL) == errSecSuccess) {
#ifdef HARA_PREVIEW_LOCAL_B
        ok = minimal_signature(code, true);
#else
        ok = minimal_signature(code, false);
#endif
    }
    if (code) CFRelease(code);
    CFRelease(url);
    return ok && safe_path(path) && !lstat(path, &after)
        && before.st_dev == after.st_dev && before.st_ino == after.st_ino
        && before.st_size == after.st_size && before.st_mode == after.st_mode
        && before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec
        && before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec
        && before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec
        && before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec;
}

static void close_fd(int *fd) { if (*fd >= 0) { close(*fd); *fd = -1; } }
static bool nonblock(int fd) { return fcntl(fd, F_SETFL, O_NONBLOCK) != -1; }
// The listener belongs to the private native parent. The supervisor connects after exec;
// the parent obtains the kernel peer audit token, not a self-reported identifier.
static int readiness_socket(const char *path, uint64_t deadline) {
    struct sockaddr_un address = {0};
    size_t len = path ? strlen(path) : 0;
    if (!len || path[0] != '/' || len >= sizeof(address.sun_path)) return -1;
    char parent[sizeof(address.sun_path)], canonical[PATH_MAX];
    memcpy(parent, path, len + 1);
    char *slash = strrchr(parent, '/');
    if (!slash || slash == parent) return -1;
    *slash = 0;
    struct stat st;
    if (!realpath(parent, canonical) || strcmp(parent, canonical) || lstat(parent, &st)
        || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0777) != 0700
        || lstat(path, &st) || !S_ISSOCK(st.st_mode) || st.st_uid != getuid()) return -1;
    address.sun_family = AF_UNIX;
    address.sun_len = (uint8_t)(offsetof(struct sockaddr_un, sun_path) + len + 1);
    memcpy(address.sun_path, path, len + 1);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || !nonblock(fd)) goto fail;
    if (connect(fd, (struct sockaddr *)&address, address.sun_len) != 0) {
        if (errno != EINPROGRESS && errno != EAGAIN) goto fail;
        bool connected = false;
        while (!interrupted && now_ms() < deadline) {
            struct pollfd p = {fd, POLLOUT, 0};
            int ready = poll(&p, 1, 20);
            if (ready < 0 && errno == EINTR) continue;
            if (ready < 0) goto fail;
            if (!ready) continue;
            int error = 0; socklen_t size = sizeof(error);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) || error) goto fail;
            connected = true; break;
        }
        if (!connected) goto fail;
    }
    if (interrupted || now_ms() >= deadline || write(fd, "R", 1) != 1) goto fail;
    return fd;
fail:
    close(fd); return -1;
}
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
#ifdef HARA_PREVIEW_LOCAL_B
    if (argc != 5) return 1;
#else
    if (argc != 4) return 1;
#endif
    if (!safe_path(argv[1])) return 1;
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
    // Keep the exact closed requirement for both checks. The native parent verifies
    // this running supervisor's audit-token identity before it sends G.
#ifdef HARA_PREVIEW_LOCAL_B
    SecRequirementRef expected = worker_requirement(argv[4]);
#else
    SecRequirementRef expected = worker_requirement();
#endif
    if (!expected) return 1;
    if (!verified_worker(argv[1], expected) || interrupted || now_ms() >= deadline) {
        CFRelease(expected); return 1;
    }
    int peer = readiness_socket(argv[3], deadline);
    if (peer < 0 || !nonblock(STDIN_FILENO) || write(STDOUT_FILENO, "R", 1) != 1) {
        close_fd(&peer); CFRelease(expected); return 1;
    }
    unsigned char go = 0;
    while (!interrupted && now_ms() < deadline) {
        struct pollfd p = { STDIN_FILENO, POLLIN, 0 };
        int ready = poll(&p, 1, 20);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) break;
        if (!ready) continue;
        ssize_t n = read(STDIN_FILENO, &go, 1);
        if (n < 0 && (errno == EAGAIN || errno == EINTR)) continue;
        if (n != 1 || go != 'G') { go = 0; break; }
        break;
    }
    close_fd(&peer);
    if (go != 'G' || interrupted || now_ms() >= deadline) { CFRelease(expected); return 1; }
    unsigned char *input = malloc(input_cap + 1), *output = malloc(output_cap + 1);
    size_t in_len = 0, out_len = 0, sent = 0;
    if (!input || !output || !nonblock(STDIN_FILENO)
        || !bounded_read(STDIN_FILENO, input, input_cap + 1, &in_len, deadline) || in_len > input_cap) {
        free(input); free(output); CFRelease(expected); return 1;
    }
    // No directory/subpath grant; the literal slash is needed by dyld as in workspace-search-scanner.
    char profile[4096];
    int profile_len = snprintf(profile, sizeof(profile),
        "(version 1)\n(deny default)\n"
        "(allow process-exec file-map-executable (literal \"%s\"))\n"
        "(allow file-read-data file-read-metadata (literal \"/\" \"%s\"))\n",
        argv[1], argv[1]);
    if (profile_len < 0 || (size_t)profile_len >= sizeof(profile)) { free(input); free(output); CFRelease(expected); return 1; }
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
    // Repeat the same static worker verification immediately before exec. No
    // document bytes are sent to the worker until this check and spawn succeed.
    if (interrupted || now_ms() >= deadline || !verified_worker(argv[1], expected)
        || interrupted || now_ms() >= deadline || posix_spawn(&child, args[0], &fa, &attr, args, empty_env)) {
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
    free(input); free(output); CFRelease(expected);
    return rc;
}
