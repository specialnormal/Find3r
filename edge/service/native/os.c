/* What Blood calls: texts come with their size there, and the systems want a zero at the end. */
#include <stdlib.h>
#include <string.h>

#include "os.h"

typedef struct {
    char *at;
    char near[1024];
} Path;
/* None can hold a zero, or another file would be meant than the one that was checked. */
static int hold(Path *path, const uint8_t *text, size_t size) {
    if (size > 0 && memchr(text, 0, size)) return 0;
    path->at = size < sizeof path->near ? path->near : malloc(size + 1);
    if (!path->at) return 0;
    if (size > 0) memcpy(path->at, text, size);
    path->at[size] = 0;
    return 1;
}
static void let_go(Path *path) {
    if (path->at != path->near) free(path->at);
}

#define ONE(type, name, more, call)                                 \
    type f3_os_##name(const uint8_t *text, size_t size more) {      \
        Path path;                                                  \
        if (!hold(&path, text, size)) return -F3_EINVAL;            \
        type code = call;                                           \
        let_go(&path);                                              \
        return code;                                                \
    }
#define AND(...) , __VA_ARGS__
#define TWO(name)                                                                                              \
    int32_t f3_os_##name(const uint8_t *from, size_t from_size, const uint8_t *to, size_t to_size) {           \
        Path old, path;                                                                                        \
        if (!hold(&old, from, from_size)) return -F3_EINVAL;                                                   \
        int32_t code = -F3_EINVAL;                                                                             \
        if (hold(&path, to, to_size)) {                                                                        \
            code = os_##name(old.at, path.at);                                                                 \
            let_go(&path);                                                                                     \
        }                                                                                                      \
        let_go(&old);                                                                                          \
        return code;                                                                                           \
    }

ONE(int64_t, open, AND(int32_t how), os_open(path.at, how))
ONE(int32_t, sync_folder, , os_sync_folder(path.at))
ONE(int32_t, look, AND(int32_t follow, int64_t *out, size_t room), os_look(path.at, follow, out, room))
ONE(int32_t, remove, , os_remove(path.at))
ONE(int32_t, remove_folder, , os_remove_folder(path.at))
ONE(int32_t, make_folder, , os_make_folder(path.at))
ONE(int32_t, freeze, , os_freeze(path.at))
ONE(int64_t, names, AND(uint8_t *out, size_t room), os_names(path.at, out, room))
ONE(int64_t, real, AND(uint8_t *out, size_t room), os_real(path.at, out, room))
ONE(int64_t, free, , os_free(path.at))
ONE(int32_t, create_private, AND(int32_t folder), os_create_private(path.at, folder))
ONE(int32_t, close_private, AND(int32_t folder), os_close_private(path.at, folder))
ONE(int32_t, is_private, , os_is_private(path.at))
ONE(int64_t, read_private, AND(uint8_t *out, size_t room), os_read_private(path.at, out, room))
ONE(int32_t, take_mark, AND(int64_t *id, size_t room), os_take_mark(path.at, id, room))
ONE(int32_t, restore_mark, AND(const int64_t *id, size_t room), os_restore_mark(path.at, id, room))
ONE(int32_t, foreign, , os_foreign(path.at))
ONE(int32_t, zone, AND(int64_t milli), os_zone(path.at, milli))
TWO(rename)
TWO(link)

int32_t f3_os_shut(int64_t handle) { return os_shut(handle); }
int64_t f3_os_read(int64_t handle, uint64_t at, uint8_t *out, size_t room) { return os_read(handle, at, out, room); }
int32_t f3_os_write(int64_t handle, uint64_t at, const uint8_t *byte, size_t size) { return os_write(handle, at, byte, size); }
int32_t f3_os_sync(int64_t handle) { return os_sync(handle); }
int32_t f3_os_look_open(int64_t handle, int64_t *out, size_t room) { return os_look_open(handle, out, room); }
int64_t f3_os_temporary(uint8_t *out, size_t room) { return os_temporary(out, room); }
int64_t f3_os_user(uint8_t *out, size_t room) { return os_user(out, room); }
void f3_os_nap(uint32_t millis) { os_nap(millis); }
