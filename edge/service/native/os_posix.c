#ifdef __linux__
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/mount.h>
#include <sys/param.h>
#else
#include <sys/vfs.h>
#endif

#include "os.h"

static int32_t failed(void) {
    switch (errno) {
        case ENOENT: return -F3_ENOENT;
        case ENOTDIR: return -F3_ENOTDIR;
        case EEXIST: return -F3_EEXIST;
        case EISDIR: return -F3_EISDIR;
        case ENOTEMPTY: return -F3_ENOTEMPTY;
        case ELOOP: return -F3_ELOOP;
        case ENAMETOOLONG: return -F3_ENAMETOOLONG;
        case EILSEQ: return -F3_EILSEQ;
        case EACCES: return -F3_EACCES;
        case EPERM: return -F3_EPERM;
        case EROFS: return -F3_EROFS;
        case EBUSY: return -F3_EBUSY;
        case ENOSPC: return -F3_ENOSPC;
        case EDQUOT: return -F3_EDQUOT;
        case EMLINK: return -F3_EMLINK;
        case EINVAL: return -F3_EINVAL;
        case ENOSYS: return -F3_ENOTSUP;
        case ENOTSUP: return -F3_ENOTSUP;
#if EOPNOTSUPP != ENOTSUP
        case EOPNOTSUPP: return -F3_ENOTSUP;
#endif
        default: return -(F3_OTHER + errno);
    }
}
static int32_t done(int code) {
    return code == 0 ? 0 : failed();
}

int64_t os_open(const char *path, int32_t how) {
    /* Reading follows no link, and does not wait for a writer should the name now be a pipe. */
    static const int flag[] = {O_RDONLY | O_NOFOLLOW | O_NONBLOCK, O_WRONLY | O_CREAT | O_EXCL, O_RDWR, O_WRONLY | O_CREAT};
    int handle;
    if (how < F3_HOW_READ || how > F3_HOW_ADD) return -F3_EINVAL;
    do handle = open(path, flag[how] | O_CLOEXEC, how == F3_HOW_ADD ? 0600 : 0666);
    while (handle < 0 && errno == EINTR);
    return handle < 0 ? failed() : handle;
}
int32_t os_shut(int64_t handle) {
    return done(close((int)handle) == 0 || errno == EINTR ? 0 : -1);
}
int64_t os_read(int64_t handle, uint64_t at, uint8_t *out, size_t room) {
    ssize_t count;
    do count = pread((int)handle, out, room, (off_t)at);
    while (count < 0 && errno == EINTR);
    return count < 0 ? failed() : count;
}
int32_t os_write(int64_t handle, uint64_t at, const uint8_t *byte, size_t size) {
    while (size > 0) {
        ssize_t count = pwrite((int)handle, byte, size, (off_t)at);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) return failed();
        byte += count;
        at += (uint64_t)count;
        size -= (size_t)count;
    }
    return 0;
}
int32_t os_sync(int64_t handle) {
#ifdef __APPLE__
    /* There `fsync` only hands data to the drive, whose cache a power cut empties. Some file systems refuse this. */
    if (fcntl((int)handle, F_FULLFSYNC) != -1) return 0;
#endif
    int code;
    do code = fsync((int)handle);
    while (code != 0 && errno == EINTR);
    return done(code);
}
int32_t os_sync_folder(const char *path) {
    int handle = open(path, O_RDONLY | O_CLOEXEC);
    if (handle < 0) return failed();
    int32_t code = os_sync(handle);
    close(handle);
    return code;
}

static int32_t fill(const struct stat *found, int64_t *out, size_t room) {
    if (room < F3_LOOK_ALL) return -F3_EINVAL;
#ifdef __APPLE__
    struct timespec time = found->st_mtimespec;
#else
    struct timespec time = found->st_mtim;
#endif
    mode_t mode = found->st_mode;
    out[F3_LOOK_KIND] = S_ISREG(mode)   ? F3_KIND_FILE
                        : S_ISDIR(mode) ? F3_KIND_FOLDER
                        : S_ISLNK(mode) ? F3_KIND_LINK
                                        : F3_KIND_REST;
    out[F3_LOOK_SIZE] = (int64_t)found->st_size;
    out[F3_LOOK_TIME] = (int64_t)time.tv_sec * 1000000000 + time.tv_nsec;
    out[F3_LOOK_ID] = (int64_t)found->st_ino;
    out[F3_LOOK_MODE] = mode & 07777;
    out[F3_LOOK_DISK] = (int64_t)found->st_dev;
    return 0;
}
int32_t os_look(const char *path, int32_t follow, int64_t *out, size_t room) {
    struct stat found;
    if ((follow ? stat(path, &found) : lstat(path, &found)) != 0) return failed();
    return fill(&found, out, room);
}
int32_t os_look_open(int64_t handle, int64_t *out, size_t room) {
    struct stat found;
    if (fstat((int)handle, &found) != 0) return failed();
    return fill(&found, out, room);
}

int32_t os_rename(const char *from, const char *to) {
    return done(rename(from, to));
}
int32_t os_link(const char *from, const char *to) {
    return done(link(from, to));
}
int32_t os_remove(const char *path) {
    return done(unlink(path));
}
int32_t os_remove_folder(const char *path) {
    return done(rmdir(path));
}
int32_t os_make_folder(const char *path) {
    return done(mkdir(path, 0777));
}
int32_t os_freeze(const char *path) {
    return done(chmod(path, 0400));
}

int64_t os_names(const char *path, uint8_t *out, size_t room) {
    DIR *folder = opendir(path);
    if (!folder) return failed();
    size_t used = 0;
    int64_t code = 0;
    while (1) {
        errno = 0;
        struct dirent *item = readdir(folder);
        if (!item) {
            if (errno != 0) code = failed();
            break;
        }
        const char *name = item->d_name;
        if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) continue;
        uint8_t kind = F3_KIND_REST;
        if (item->d_type == DT_REG) kind = F3_KIND_FILE;
        else if (item->d_type == DT_DIR) kind = F3_KIND_FOLDER;
        else if (item->d_type == DT_LNK) kind = F3_KIND_LINK;
        else if (item->d_type == DT_UNKNOWN) {
            struct stat found;
            if (fstatat(dirfd(folder), name, &found, AT_SYMLINK_NOFOLLOW) == 0) {
                kind = S_ISREG(found.st_mode)   ? F3_KIND_FILE
                       : S_ISDIR(found.st_mode) ? F3_KIND_FOLDER
                       : S_ISLNK(found.st_mode) ? F3_KIND_LINK
                                                : F3_KIND_REST;
            }
        }
        size_t size = strlen(name) + 1;
        if (used + size + 1 <= room) {
            out[used] = kind;
            memcpy(out + used + 1, name, size);
        }
        used += size + 1;
    }
    closedir(folder);
    return code < 0 ? code : (int64_t)used;
}

static int64_t text(const char *found, uint8_t *out, size_t room) {
    size_t size = strlen(found);
    if (size <= room) memcpy(out, found, size);
    return (int64_t)size;
}
int64_t os_real(const char *path, uint8_t *out, size_t room) {
    char *found = realpath(path, NULL);
    if (!found) return failed();
    int64_t size = text(found, out, room);
    free(found);
    return size;
}
int64_t os_temporary(uint8_t *out, size_t room) {
    static const char *const name[] = {"TMPDIR", "TMP", "TEMP"};
    for (size_t i = 0; i < 3; i++) {
        const char *found = getenv(name[i]);
        if (found && found[0] == '/') return text(found, out, room);
    }
    return text("/tmp", out, room);
}
int64_t os_free(const char *path) {
    struct statfs found;
    if (statfs(path, &found) != 0) return failed();
    uint64_t size = (uint64_t)found.f_bavail * (uint64_t)found.f_bsize;
    return size > INT64_MAX ? INT64_MAX : (int64_t)size;
}

/* The mode is there from the first moment, and the umask can only take more away. */
int32_t os_create_private(const char *path, int32_t folder) {
    if (folder) return done(mkdir(path, 0700));
    int handle = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    return handle < 0 ? failed() : done(close(handle));
}
int32_t os_close_private(const char *path, int32_t folder) {
    struct stat found;
    if (lstat(path, &found) != 0) return failed();
    return done(chmod(path, (found.st_mode & 0700) | (folder ? 0700 : 0600)));
}
int32_t os_is_private(const char *path) {
    struct stat found;
    if (lstat(path, &found) != 0) return failed();
    return (found.st_mode & 077) == 0;
}
int64_t os_read_private(const char *path, uint8_t *out, size_t room) {
    int handle = open(path, O_RDONLY | O_CLOEXEC);
    if (handle < 0) return failed();
    size_t used = 0;
    int64_t count = 0;
    while (used < room && (count = os_read(handle, used, out + used, room - used)) > 0) used += (size_t)count;
    close(handle);
    return count < 0 ? count : (int64_t)used;
}
int64_t os_user(uint8_t *out, size_t room) {
    char number[24];
    snprintf(number, sizeof number, "%lu", (unsigned long)getuid());
    return text(number, out, room);
}

int32_t os_take_mark(const char *path, int64_t *id, size_t room) {
    (void)path, (void)id, (void)room;
    return 0;
}
int32_t os_restore_mark(const char *path, const int64_t *id, size_t room) {
    (void)path, (void)id, (void)room;
    return 0;
}
int32_t os_foreign(const char *path) {
    (void)path;
    return 0;
}
void os_nap(uint32_t millis) {
    usleep((useconds_t)millis * 1000);
}
int32_t os_zone(const char *name, int64_t milli) {
    (void)name, (void)milli;
    return F3_ZONE_NONE;
}
