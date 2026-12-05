// Tiny C entry to avoid the Rust std runtime's guard-page startup under Seatbelt.
// The parser is a no_std Rust library, with fixed buffers and no allocator.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>
#include <errno.h>
#include <signal.h>

extern size_t preview_parse(uint32_t format, const uint8_t *input, size_t length, uint8_t *output, size_t capacity);

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    const uint32_t format = !strcmp(argv[1], "md") ? 1 : !strcmp(argv[1], "csv") ? 2 : 0;
    if (!format) return 1;
    struct rlimit cpu = {2,2}, nofile = {16,16};
    if (setrlimit(RLIMIT_CPU, &cpu) || setrlimit(RLIMIT_NOFILE, &nofile)) return 1;
    const size_t cap = format == 1 ? 1000000 : 5000000;
    const size_t out_cap = format == 1 ? 8*1024*1024 : 1024*1024;
    uint8_t *input = malloc(cap+1), *output = malloc(out_cap);
    if (!input || !output) return 1;
    size_t len = 0;
    while (len <= cap) {
        ssize_t n = read(STDIN_FILENO, input+len, cap+1-len);
        if (!n) break;
        if (n < 0) { if (errno == EINTR) continue; return 1; }
        len += (size_t)n;
    }
    if (len > cap) return 1;
    size_t out_len = preview_parse(format, input, len, output, out_cap);
    if (!out_len || out_len > out_cap) return 1;
    for (size_t sent = 0; sent < out_len;) {
        ssize_t n = write(STDOUT_FILENO, output+sent, out_len-sent);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return 1;
        sent += (size_t)n;
    }
    free(input); free(output); return 0;
}
