// Native broker primitive, kept separate from parser: name of the open fd must
// match the authoritative component byte-for-byte, not a case-folded path.
#include <sys/attr.h>
#include <sys/types.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <unistd.h>

int workspace_preview_exact_fd_name(int fd, const char *expected, size_t expected_len) {
    if (!expected || !expected_len || expected_len > 255 || memchr(expected, 0, expected_len)) return 0;
    struct attrlist attrs = {0};
    attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
    attrs.commonattr = ATTR_CMN_NAME;
    // Use memcpy for the packed result to avoid assumptions about alignment.
    unsigned char buf[1024] __attribute__((aligned(8))) = {0};
    if (fgetattrlist(fd, &attrs, buf, sizeof(buf), 0)) return 0;
    uint32_t bytes = 0;
    attrreference_t ref;
    memcpy(&bytes, buf, sizeof(bytes));
    memcpy(&ref, buf + sizeof(bytes), sizeof(ref));
    if (bytes > sizeof(buf) || bytes < sizeof(bytes) + sizeof(ref)
        || ref.attr_dataoffset < (int32_t)sizeof(ref) || ref.attr_length != expected_len + 1) return 0;
    size_t offset = sizeof(bytes) + (size_t)ref.attr_dataoffset;
    if (offset > bytes || ref.attr_length > bytes - offset || buf[offset + expected_len] != 0) return 0;
    return !memcmp(buf + offset, expected, expected_len);
}
