/*
 * Files, the same on every system. A path is absolute UTF-8, and a name is never longer than the system allows. What
 * fails gives a number below zero: minus one of `F3_*`, or `F3_OTHER` and above plus the system's own number. The
 * numbers are named in `src/adapter/os_adapter.blood`.
 */
#ifndef F3_OS_H
#define F3_OS_H
#include <stddef.h>
#include <stdint.h>

enum {
    F3_ENOENT = 1, F3_ENOTDIR, F3_EEXIST, F3_EISDIR, F3_ENOTEMPTY, F3_ELOOP, F3_ENAMETOOLONG, F3_EILSEQ, F3_EACCES,
    F3_EPERM, F3_EROFS, F3_EBUSY, F3_ENOSPC, F3_EDQUOT, F3_ENOTSUP, F3_EMLINK, F3_EINVAL,
    /* Others may use it, and it only leads to another file: `privacy_adapter.blood`. */
    F3_OPEN, F3_LINK,
    F3_OTHER = 1000
};

/* How to open: for reading, a new file, one that is there, and one to add to that is made privately when absent. */
enum { F3_HOW_READ, F3_HOW_NEW, F3_HOW_CHANGE, F3_HOW_ADD };
/* What a name is. */
enum { F3_KIND_FILE = 1, F3_KIND_FOLDER, F3_KIND_LINK, F3_KIND_REST };
/* What `look` fills: kind, bytes, nanoseconds of the last change, the file's own number, its mode, its disk. */
enum { F3_LOOK_KIND, F3_LOOK_SIZE, F3_LOOK_TIME, F3_LOOK_ID, F3_LOOK_MODE, F3_LOOK_DISK, F3_LOOK_ALL };

int64_t os_open(const char *path, int32_t how);
int32_t os_shut(int64_t handle);
int64_t os_read(int64_t handle, uint64_t at, uint8_t *out, size_t room);
/* Writes every byte. */
int32_t os_write(int64_t handle, uint64_t at, const uint8_t *byte, size_t size);
/* What returned survives a power cut. */
int32_t os_sync(int64_t handle);
int32_t os_sync_folder(const char *path);
/* Without following a link, unless `follow`. */
int32_t os_look(const char *path, int32_t follow, int64_t *out, size_t room);
int32_t os_look_open(int64_t handle, int64_t *out, size_t room);
/* Replaces a file that has the name. */
int32_t os_rename(const char *from, const char *to);
int32_t os_link(const char *from, const char *to);
int32_t os_remove(const char *path);
int32_t os_remove_folder(const char *path);
int32_t os_make_folder(const char *path);
/* Nobody may write the file from now on. */
int32_t os_freeze(const char *path);
/* Each entry is its kind, its name and a zero. Gives the size, also when `out` is too small for it. */
int64_t os_names(const char *path, uint8_t *out, size_t room);
/* The real path, without links and as the disk spells it. Gives the size in the same way. */
int64_t os_real(const char *path, uint8_t *out, size_t room);
int64_t os_temporary(uint8_t *out, size_t room);
int64_t os_free(const char *path);

/* Empty and closed to others from its first moment. */
int32_t os_create_private(const char *path, int32_t folder);
int32_t os_close_private(const char *path, int32_t folder);
/* 1 when nobody but the user may do anything with it, 0 when others may. */
int32_t os_is_private(const char *path);
int64_t os_read_private(const char *path, uint8_t *out, size_t room);
int64_t os_user(uint8_t *out, size_t room);

/* The mark "read-only" of Windows, which keeps a file from being replaced. Gives 1 when it took one away. */
int32_t os_take_mark(const char *path, int64_t *id, size_t room);
int32_t os_restore_mark(const char *path, const int64_t *id, size_t room);
/* Tells Windows that a file came from elsewhere, so that it asks before it runs it. */
int32_t os_foreign(const char *path);
void os_nap(uint32_t millis);
/* Seconds that a zone such as `Asia/Bangkok` is ahead of UTC at a moment, or F3_ZONE_NONE where the system does not know
 * it. An empty name is the zone of this computer. POSIX itself obeys `TZ`, so only Windows answers. */
#define F3_ZONE_NONE INT32_MIN
int32_t os_zone(const char *name, int64_t milli);
#endif
