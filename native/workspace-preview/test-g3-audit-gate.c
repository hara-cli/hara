// Synthetic reference-runner tool only. Never bundled, never an RPC.
// Receives a child PID over its private parent pipe; kernel peer audit token
// from the fresh post-exec connection is the authority, not that PID alone.
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <bsm/libbsm.h>
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static bool hash_text(SecStaticCodeRef code, char text[41]) {
    CFDictionaryRef info = NULL;
    bool ok = false;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess || !info) return false;
    CFTypeRef hash = CFDictionaryGetValue(info, kSecCodeInfoUnique);
    CFTypeRef flags = CFDictionaryGetValue(info, kSecCodeInfoFlags);
    int32_t bits = 0;
    if (hash && CFGetTypeID(hash) == CFDataGetTypeID() && CFDataGetLength(hash) == 20
        && flags && CFGetTypeID(flags) == CFNumberGetTypeID()
        && CFNumberGetValue(flags, kCFNumberSInt32Type, &bits)
        && (bits & kSecCodeSignatureAdhoc) && (bits & kSecCodeSignatureRuntime)) {
        const UInt8 *bytes = CFDataGetBytePtr(hash);
        for (int i = 0; i < 20; i++) snprintf(text + i * 2, 3, "%02x", bytes[i]);
        ok = true;
    }
    CFRelease(info);
    return ok;
}
static bool checked_file(const char *path, char hash[41]) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, strlen(path), false);
    SecStaticCodeRef code = NULL;
    bool ok = url && SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code) == errSecSuccess && code
        && SecStaticCodeCheckValidity(code, kSecCSStrictValidate | kSecCSCheckAllArchitectures, NULL) == errSecSuccess
        && hash_text(code, hash);
    if (code) CFRelease(code);
    if (url) CFRelease(url);
    return ok;
}
static bool check_peer(int fd, pid_t pid, const char *expected) {
    if (strlen(expected) != 40 || strspn(expected, "0123456789abcdef") != 40) return false;
    char expression[64];
    if (snprintf(expression, sizeof(expression), "cdhash H\"%s\"", expected) != 50) return false;
    CFStringRef text = CFStringCreateWithCString(NULL, expression, kCFStringEncodingASCII);
    SecRequirementRef req = NULL;
    if (!text) return false;
    OSStatus status = SecRequirementCreateWithString(text, kSecCSDefaultFlags, &req);
    CFRelease(text);
    if (status != errSecSuccess || !req) { if (req) CFRelease(req); return false; }
    audit_token_t token;
    socklen_t len = sizeof(token);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &len) != 0 || len != sizeof(token)
        || audit_token_to_pid(token) != pid || audit_token_to_euid(token) != geteuid()) { CFRelease(req); return false; }
    CFDataRef data = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
    if (!data) { CFRelease(req); return false; }
    const void *keys[] = {kSecGuestAttributeAudit};
    const void *values[] = {data};
    CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    SecCodeRef guest = NULL;
    char hash[41];
    bool ok = attrs && SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &guest) == errSecSuccess
        && guest && SecCodeCheckValidity(guest, kSecCSDefaultFlags, req) == errSecSuccess
        && hash_text(guest, hash) && strcmp(hash, expected) == 0;
    if (guest) CFRelease(guest);
    if (attrs) CFRelease(attrs);
    CFRelease(data); CFRelease(req);
    return ok;
}
int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "hash") == 0) {
        char hash[41];
        if (!checked_file(argv[2], hash)) return 1;
        puts(hash); return 0;
    }
    if (argc != 4 || strcmp(argv[1], "listen") || strlen(argv[3]) != 40) return 1;
    alarm(3);
    struct sockaddr_un address = {0};
    size_t len = strlen(argv[2]);
    if (!len || len >= sizeof(address.sun_path)) return 1;
    address.sun_family = AF_UNIX;
    address.sun_len = (uint8_t)(offsetof(struct sockaddr_un, sun_path) + len + 1);
    memcpy(address.sun_path, argv[2], len + 1);
    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listener < 0 || bind(listener, (struct sockaddr *)&address, address.sun_len) ||
        chmod(argv[2], 0600) || listen(listener, 1) || write(STDOUT_FILENO, "L", 1) != 1) return 1;
    char pid_text[24];
    if (!fgets(pid_text, sizeof(pid_text), stdin)) return 1;
    char *end = NULL;
    long pid = strtol(pid_text, &end, 10);
    if (!end || strcmp(end, "\n") != 0 || pid <= 1 || pid > INT32_MAX) return 1;
    int peer = accept(listener, NULL, NULL);
    if (peer < 0) return 1;
    char ready;
    bool ok = read(peer, &ready, 1) == 1 && ready == 'R' && check_peer(peer, (pid_t)pid, argv[3]);
    if (ok) ok = write(STDOUT_FILENO, "V", 1) == 1;
    close(peer); close(listener);
    return ok ? 0 : 1;
}
