/* Darwin test fixture for native file observations. It receives only synthetic fixture paths. */
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>
#include <uuid/uuid.h>

#define MAX_BYTES (1024 * 1024)

static bool same_file(const struct stat *a, const struct stat *b) {
  return S_ISREG(b->st_mode) && b->st_nlink == 1 && a->st_dev == b->st_dev && a->st_ino == b->st_ino
      && a->st_size == b->st_size && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec
      && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec && a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec
      && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
}

static bool volume_uuid(int fd, char id[37]) {
  struct statfs filesystem;
  struct attrlist attributes = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_INFO | ATTR_VOL_UUID };
  struct { uint32_t size; uuid_t id; } result;
  if (fstatfs(fd, &filesystem) || !(filesystem.f_flags & MNT_LOCAL) || strcmp(filesystem.f_fstypename, "apfs")
      || fgetattrlist(fd, &attributes, &result, sizeof(result), 0) || result.size != sizeof(result)) return false;
  uuid_unparse_lower(result.id, id);
  return true;
}

int main(int argc, char **argv) {
  if (argc < 5 || argc > 36) return 64;
  const bool read_text = strcmp(argv[1], "read") == 0;
  if (!read_text && strcmp(argv[1], "inspect") != 0) return 64;
  const int directory_flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  int parent = open(argv[3], directory_flags);
  struct stat root_info;
  char path[PATH_MAX], actual[PATH_MAX], volume[37];
  if (parent < 0 || fstat(parent, &root_info) || fcntl(parent, F_GETPATH, path) || strcmp(path, argv[3])
      || !volume_uuid(parent, volume)) return 65;
  char chain[33][48];
  int count = 0;
  snprintf(chain[count++], sizeof(chain[0]), "%ju:%ju", (uintmax_t)root_info.st_dev, (uintmax_t)root_info.st_ino);
  for (int i = 4; i < argc; i++) {
    const char *component = argv[i];
    if (!*component || strchr(component, '/') || !strcmp(component, ".") || !strcmp(component, "..")
        || strlcat(path, "/", sizeof(path)) >= sizeof(path) || strlcat(path, component, sizeof(path)) >= sizeof(path)) return 65;
    if (i == argc - 1) break;
    const int next = openat(parent, component, directory_flags);
    struct stat info;
    if (next < 0 || fstat(next, &info) || info.st_dev != root_info.st_dev
        || fcntl(next, F_GETPATH, actual) || strcmp(actual, path)) return 65;
    snprintf(chain[count++], sizeof(chain[0]), "%ju:%ju", (uintmax_t)info.st_dev, (uintmax_t)info.st_ino);
    close(parent);
    parent = next;
  }
  const char *leaf = argv[argc - 1];
  struct stat observed;
  if (fstatat(parent, leaf, &observed, AT_SYMLINK_NOFOLLOW) || !S_ISREG(observed.st_mode)
      || observed.st_nlink != 1 || observed.st_dev != root_info.st_dev || observed.st_size < 0 || observed.st_size > MAX_BYTES) return 65;
  char witness[8192];
  const int written = snprintf(witness, sizeof(witness), "%s\n%s\n%ju\n%ju\n%ju\n%ju\n%jd\n%jd%09ld\n%jd%09ld\n", path, volume,
      (uintmax_t)root_info.st_dev, (uintmax_t)root_info.st_ino, (uintmax_t)observed.st_dev, (uintmax_t)observed.st_ino,
      (intmax_t)observed.st_size, (intmax_t)observed.st_mtimespec.tv_sec, observed.st_mtimespec.tv_nsec,
      (intmax_t)observed.st_ctimespec.tv_sec, observed.st_ctimespec.tv_nsec);
  if (written < 0 || (size_t)written >= sizeof(witness)) return 65;
  for (int i = 0; i < count; i++) {
    if (strlcat(witness, chain[i], sizeof(witness)) >= sizeof(witness) || strlcat(witness, "\n", sizeof(witness)) >= sizeof(witness)) return 65;
  }
  char *bytes = NULL;
  if (read_text) {
    if (strcmp(witness, argv[2])) return 65;
    const int fd = openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    struct stat before, after, located;
    if (fd < 0 || fstat(fd, &before) || !same_file(&observed, &before) || fcntl(fd, F_GETPATH, actual) || strcmp(path, actual)) return 65;
    bytes = malloc((size_t)observed.st_size + 1);
    if (!bytes) return 65;
    ssize_t n;
    size_t total = 0;
    while ((n = read(fd, bytes + total, (size_t)observed.st_size + 1 - total)) > 0) total += (size_t)n;
    if (n < 0 || total != (size_t)observed.st_size || fstat(fd, &after) || !same_file(&before, &after)
        || fcntl(fd, F_GETPATH, actual) || strcmp(actual, path) || fstatat(parent, leaf, &located, AT_SYMLINK_NOFOLLOW)
        || !same_file(&after, &located)) return 65;
    close(fd);
  }
  close(parent);
  puts(witness);
  if (bytes) {
    fwrite(bytes, 1, (size_t)observed.st_size, stdout);
    free(bytes);
  }
  return 0;
}
