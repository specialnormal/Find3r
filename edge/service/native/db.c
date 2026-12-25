/*
 * SQLite without pointers to pointers. A handle is the address as a number, and 0 is none. Every function that can
 * fail gives SQLite's own code, where 0 is success, 100 a row and 101 the end.
 */
#include <stdint.h>
#include <string.h>

#include "vendor/sqlite-autoconf-3550000/sqlite3.h"

#define DB(handle) ((sqlite3 *)(uintptr_t)(handle))
#define ASK(handle) ((sqlite3_stmt *)(uintptr_t)(handle))

/* `mode`: 0 for reading alone, 1 for a file that must exist, 2 to make it. */
int32_t f3_db_open(const uint8_t *path, size_t size, int32_t mode, uint64_t *out, size_t count) {
    static const int flag[] = {SQLITE_OPEN_READONLY, SQLITE_OPEN_READWRITE, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE};
    sqlite3 *db = NULL;
    char *name = sqlite3_malloc64(size + 1);
    if (mode < 0 || mode > 2 || count != 1 || !name || memchr(path, 0, size)) {
        sqlite3_free(name);
        return SQLITE_MISUSE;
    }
    memcpy(name, path, size);
    name[size] = 0;
    int code = sqlite3_open_v2(name, &db, flag[mode] | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_EXRESCODE, NULL);
    sqlite3_free(name);
    if (code != SQLITE_OK) {
        sqlite3_close_v2(db);
        db = NULL;
    }
    out[0] = (uint64_t)(uintptr_t)db;
    return code;
}
int32_t f3_db_close(uint64_t db) {
    return sqlite3_close_v2(DB(db));
}
int32_t f3_db_wait(uint64_t db, int32_t millis) {
    return sqlite3_busy_timeout(DB(db), millis);
}
/* One statement or many, without parameters and without rows to read. */
int32_t f3_db_run(uint64_t db, const uint8_t *text, size_t size) {
    char *whole = sqlite3_malloc64(size + 1);
    if (!whole) return SQLITE_NOMEM;
    memcpy(whole, text, size);
    whole[size] = 0;
    int code = sqlite3_exec(DB(db), whole, NULL, NULL, NULL);
    sqlite3_free(whole);
    return code;
}
int32_t f3_db_error(uint64_t db) {
    return sqlite3_extended_errcode(DB(db));
}
int64_t f3_db_change(uint64_t db) {
    return sqlite3_changes64(DB(db));
}

int32_t f3_ask_open(uint64_t db, const uint8_t *text, size_t size, uint64_t *out, size_t count) {
    sqlite3_stmt *ask = NULL;
    if (count != 1 || size > INT32_MAX) return SQLITE_MISUSE;
    int code = sqlite3_prepare_v2(DB(db), (const char *)text, (int)size, &ask, NULL);
    out[0] = (uint64_t)(uintptr_t)ask;
    return code;
}
void f3_ask_close(uint64_t ask) {
    sqlite3_finalize(ASK(ask));
}
int32_t f3_ask_text(uint64_t ask, int32_t at, const uint8_t *text, size_t size) {
    return sqlite3_bind_text64(ASK(ask), at, size ? (const char *)text : "", size, SQLITE_TRANSIENT, SQLITE_UTF8);
}
int32_t f3_ask_blob(uint64_t ask, int32_t at, const uint8_t *byte, size_t size) {
    return size ? sqlite3_bind_blob64(ASK(ask), at, byte, size, SQLITE_TRANSIENT) : sqlite3_bind_zeroblob(ASK(ask), at, 0);
}
int32_t f3_ask_number(uint64_t ask, int32_t at, int64_t number) {
    return sqlite3_bind_int64(ASK(ask), at, number);
}
int32_t f3_ask_null(uint64_t ask, int32_t at) {
    return sqlite3_bind_null(ASK(ask), at);
}
int32_t f3_ask_step(uint64_t ask) {
    return sqlite3_step(ASK(ask));
}
int32_t f3_ask_again(uint64_t ask) {
    int code = sqlite3_reset(ASK(ask));
    sqlite3_clear_bindings(ASK(ask));
    return code;
}
/* 1 number, 2 real, 3 text, 4 bytes, 5 nothing. */
int32_t f3_row_kind(uint64_t ask, int32_t at) {
    return sqlite3_column_type(ASK(ask), at);
}
int64_t f3_row_number(uint64_t ask, int32_t at) {
    return sqlite3_column_int64(ASK(ask), at);
}
/* The bytes of a text or of a blob. Gives their count, also when `out` is too small for them. */
int64_t f3_row_byte(uint64_t ask, int32_t at, uint8_t *out, size_t size) {
    const void *byte = sqlite3_column_blob(ASK(ask), at);
    int64_t all = sqlite3_column_bytes(ASK(ask), at);
    if (all > 0 && byte && (uint64_t)all <= size) memcpy(out, byte, (size_t)all);
    return all;
}
