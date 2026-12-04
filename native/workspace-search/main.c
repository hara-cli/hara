#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* The Host passes the admitted root on fd 3. The protocol has no path or command argument. */
enum { MAX_DEPTH = 12, LIST_COUNT = 16, FILE_BYTES = 128 * 1024, TOTAL_BYTES = 8 * 1024 * 1024 };
struct entry {
    ino_t ino;
    unsigned char type;
    char name[NAME_MAX + 1];
};
struct directory {
    DIR *stream;
    struct stat identity;
    char path[PATH_MAX];
    char name[NAME_MAX + 1];
    struct entry entries[LIST_COUNT];
    int count;
    int listed;
};
static struct directory dirs[MAX_DEPTH + 1];
static size_t remaining = TOTAL_BYTES;
static int depth;

static int same_node(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_mode == b->st_mode;
}

static int same_file(const struct stat *a, const struct stat *b) {
    return same_node(a, b) && S_ISREG(b->st_mode) && b->st_nlink == 1 && a->st_size == b->st_size
        && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec
        && a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
}

static int has_path(int fd, const char *path) {
    char actual[PATH_MAX];
    return fcntl(fd, F_GETPATH, actual) == 0 && strcmp(actual, path) == 0;
}

static int chain_current(void) {
    for (int i = 0; i <= depth; i++) {
        const int fd = dirfd(dirs[i].stream);
        struct stat observed;
        if (fstat(fd, &observed) || !same_node(&dirs[i].identity, &observed) || !has_path(fd, dirs[i].path)) return 0;
        if (i && (fstatat(dirfd(dirs[i - 1].stream), dirs[i].name, &observed, AT_SYMLINK_NOFOLLOW)
            || !same_node(&dirs[i].identity, &observed))) return 0;
    }
    return 1;
}

static void put_hex(const unsigned char *bytes, size_t size) {
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < size; i++) {
        putchar(hex[bytes[i] >> 4]);
        putchar(hex[bytes[i] & 15]);
    }
}

static int hex_digit(char value) {
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}

static int name_from_hex(const char *hex, char *name) {
    const size_t size = hex ? strlen(hex) : 0;
    if (!size || size > 2 * NAME_MAX || size % 2 != 0) return 0;
    for (size_t i = 0; i < size; i += 2) {
        const int high = hex_digit(hex[i]), low = hex_digit(hex[i + 1]);
        if (high < 0 || low < 0) return 0;
        const char value = (char)((high << 4) | low);
        if (value == '\0' || value == '/' || value == '\\') return 0;
        name[i / 2] = value;
    }
    name[size / 2] = '\0';
    return strcmp(name, ".") && strcmp(name, "..");
}

static int number(const char *text, int max) {
    if (!text || !*text || strlen(text) > 6) return -1;
    int result = 0;
    for (; *text; text++) {
        if (*text < '0' || *text > '9') return -1;
        result = 10 * result + *text - '0';
    }
    return result <= max ? result : -1;
}

static int child_path(const char *name, char path[PATH_MAX]) {
    const char *base = dirs[depth].path;
    const int length = snprintf(path, PATH_MAX, "%s%s%s", base, strcmp(base, "/") ? "/" : "", name);
    return length > 0 && length < PATH_MAX;
}

static const struct entry *listed_entry(const char *name, unsigned char type) {
    const struct directory *dir = &dirs[depth];
    for (int i = 0; i < dir->count; i++)
        if (dir->entries[i].type == type && !strcmp(name, dir->entries[i].name)) return &dir->entries[i];
    return NULL;
}

static void enter(const char *name) {
    if (depth >= MAX_DEPTH) { puts("skip"); return; }
    struct directory *next = &dirs[depth + 1];
    const struct entry *expected = listed_entry(name, DT_DIR);
    if (dirs[depth].listed && !expected) { puts("skip"); return; }
    if (!child_path(name, next->path)) { puts("skip"); return; }
    const int fd = openat(dirfd(dirs[depth].stream), name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) { puts("skip"); return; }
    if (fstat(fd, &next->identity) || !S_ISDIR(next->identity.st_mode)
        || next->identity.st_dev != dirs[0].identity.st_dev || (expected && next->identity.st_ino != expected->ino)
        || !has_path(fd, next->path) || !chain_current()) {
        close(fd); puts("skip"); return;
    }
    next->stream = fdopendir(fd);
    if (!next->stream) { close(fd); puts("skip"); return; }
    strlcpy(next->name, name, sizeof(next->name));
    next->listed = next->count = 0;
    depth++;
    puts("ok");
}

static int list(int count) {
    struct directory *dir = &dirs[depth];
    dir->listed = 1;
    dir->count = 0;
    fputs("L", stdout);
    for (int i = 0; i < count; i++) {
        errno = 0;
        const struct dirent *entry = readdir(dir->stream);
        if (!entry && errno) return 0;
        if (!entry) { fputs(" -", stdout); break; }
        struct entry *seen = &dir->entries[dir->count++];
        seen->ino = entry->d_ino; seen->type = entry->d_type;
        strlcpy(seen->name, entry->d_name, sizeof(seen->name));
        printf(" %c", entry->d_type == DT_DIR ? 'd' : entry->d_type == DT_REG ? 'f' : 'x');
        put_hex((const unsigned char *)entry->d_name, entry->d_namlen);
    }
    return chain_current() && putchar('\n') != EOF;
}

static void leaf(const char *name) {
    const int parent = dirfd(dirs[depth].stream);
    struct stat named, opened, after;
    char path[PATH_MAX];
    const struct entry *expected = listed_entry(name, DT_REG);
    if (!expected || !child_path(name, path) || fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW)
        || !S_ISREG(named.st_mode) || named.st_nlink != 1 || named.st_dev != dirs[0].identity.st_dev
        || named.st_ino != expected->ino || named.st_size < 0) { puts("skip"); return; }
    if (named.st_size > FILE_BYTES) { puts("large"); return; }
    if ((size_t)named.st_size > remaining) { puts("budget"); return; }
    const int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) { puts("skip"); return; }
    unsigned char bytes[FILE_BYTES];
    size_t total = 0;
    int valid = fstat(fd, &opened) == 0 && same_file(&named, &opened) && has_path(fd, path) && chain_current();
    while (valid && total < (size_t)named.st_size) {
        const ssize_t count = read(fd, bytes + total, (size_t)named.st_size - total);
        if (count <= 0) valid = 0;
        else { total += (size_t)count; remaining -= (size_t)count; }
    }
    valid = valid && fstat(fd, &after) == 0 && same_file(&opened, &after) && has_path(fd, path)
        && fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) == 0 && same_file(&after, &named) && chain_current();
    close(fd);
    if (!valid) { puts("skip"); return; }
    fputs("F", stdout);
    put_hex(bytes, total);
    putchar('\n');
}

int main(void) {
    if (fstat(3, &dirs[0].identity) || !S_ISDIR(dirs[0].identity.st_mode) || fcntl(3, F_GETPATH, dirs[0].path)
        || fcntl(3, F_SETFD, FD_CLOEXEC) < 0 || !(dirs[0].stream = fdopendir(3))) return 65;
    char request[2 * NAME_MAX + 32];
    while (fgets(request, sizeof(request), stdin)) {
        if (!strchr(request, '\n') || !chain_current()) return 65;
        char *rest = NULL;
        const char *action = strtok_r(request, " \n", &rest);
        const int id = number(strtok_r(NULL, " \n", &rest), MAX_DEPTH);
        const char *argument = strtok_r(NULL, " \n", &rest);
        if (!action || strlen(action) != 1 || id != depth || strtok_r(NULL, " \n", &rest)) return 65;
        if (*action == 'L') {
            const int count = number(argument, LIST_COUNT);
            if (count < 1 || !list(count)) return 65;
        } else if (*action == 'U' && depth && !argument) {
            closedir(dirs[depth--].stream); puts("ok");
        } else if (*action == 'D' || *action == 'R') {
            char name[NAME_MAX + 1];
            if (!name_from_hex(argument, name)) return 65;
            if (*action == 'D') enter(name); else leaf(name);
        } else return 65;
        if (fflush(stdout) != 0) return 65;
    }
    return ferror(stdin) ? 65 : 0;
}
