/* The Unicode forms that JavaScript's `normalize` knows, over utf8proc, and its letters, over a table of them. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "case.h"
#include "vendor/utf8proc-2.12.0/utf8proc.h"

/* `form`: 0 NFC, 1 NFD, 2 NFKD. Gives the size, also when `out` is too small for it, or less than 0. */
static int64_t normal(const uint8_t *text, size_t size, int32_t form, uint8_t *out, size_t room) {
    static const int option[] = {UTF8PROC_STABLE | UTF8PROC_COMPOSE, UTF8PROC_STABLE | UTF8PROC_DECOMPOSE,
                                 UTF8PROC_STABLE | UTF8PROC_DECOMPOSE | UTF8PROC_COMPAT};
    utf8proc_uint8_t *made = NULL;
    if (form < 0 || form > 2) return -1;
    if (size == 0) return 0;
    utf8proc_ssize_t count = utf8proc_map(text, (utf8proc_ssize_t)size, &made, (utf8proc_option_t)option[form]);
    if (count >= 0 && (size_t)count <= room) memcpy(out, made, (size_t)count);
    free(made);
    return count;
}

static int32_t find(const uint32_t (*table)[4], size_t count, uint32_t code) {
    size_t low = 0, high = count;
    while (low < high) {
        size_t middle = (low + high) / 2;
        if (table[middle][0] == code) return (int32_t)middle;
        if (table[middle][0] < code) low = middle + 1;
        else high = middle;
    }
    return -1;
}
static int within(const uint32_t (*range)[2], size_t count, uint32_t code) {
    size_t low = 0, high = count;
    while (low < high) {
        size_t middle = (low + high) / 2;
        if (code < range[middle][0]) high = middle;
        else if (code > range[middle][1]) low = middle + 1;
        else return 1;
    }
    return 0;
}
#define COUNT(table) (sizeof(table) / sizeof((table)[0]))

/* One letter as JavaScript maps it when it stands alone. Gives how many of `out` it filled, up to 3. */
int32_t f3_letter(uint32_t code, int32_t upper, uint32_t *out, size_t room) {
    if (room < 3) return -1;
    int32_t at = upper ? find(upper_of, COUNT(upper_of), code) : find(lower_of, COUNT(lower_of), code);
    if (at < 0) {
        out[0] = code;
        return 1;
    }
    const uint32_t *row = upper ? upper_of[at] : lower_of[at];
    int32_t count = 0;
    while (count < 3 && row[count + 1]) {
        out[count] = row[count + 1];
        count++;
    }
    return count;
}

/* The last letter that decides, before `at` or from `at` on. */
static int beside(const uint8_t *text, size_t size, size_t at, int forward) {
    utf8proc_int32_t code;
    if (forward) {
        while (at < size) {
            utf8proc_ssize_t wide = utf8proc_iterate(text + at, (utf8proc_ssize_t)(size - at), &code);
            if (wide <= 0) return 0;
            if (!within(ignorable, COUNT(ignorable), (uint32_t)code)) return within(cased, COUNT(cased), (uint32_t)code);
            at += (size_t)wide;
        }
        return 0;
    }
    while (at > 0) {
        size_t start = at - 1;
        while (start > 0 && (text[start] & 0xC0) == 0x80) start--;
        if (utf8proc_iterate(text + start, (utf8proc_ssize_t)(at - start), &code) <= 0) return 0;
        if (!within(ignorable, COUNT(ignorable), (uint32_t)code)) return within(cased, COUNT(cased), (uint32_t)code);
        at = start;
    }
    return 0;
}

/* `toLowerCase` or `toUpperCase` of a whole text. Gives the size, also when `out` is too small, or less than 0. */
static int64_t whole_case(const uint8_t *text, size_t size, int32_t upper, uint8_t *out, size_t room) {
    size_t at = 0, used = 0;
    while (at < size) {
        utf8proc_int32_t code;
        utf8proc_ssize_t wide = utf8proc_iterate(text + at, (utf8proc_ssize_t)(size - at), &code);
        if (wide <= 0) return -1;
        uint32_t made[3];
        int32_t count = f3_letter((uint32_t)code, upper, made, 3);
        /* A sigma at the end of a word has a form of its own. */
        if (!upper && code == 0x3A3 && beside(text, size, at, 0) && !beside(text, size, at + (size_t)wide, 1)) made[0] = 0x3C2;
        for (int32_t i = 0; i < count; i++) {
            utf8proc_uint8_t one[4];
            utf8proc_ssize_t part = utf8proc_encode_char((utf8proc_int32_t)made[i], one);
            if (used + (size_t)part <= room) memcpy(out + used, one, (size_t)part);
            used += (size_t)part;
        }
        at += (size_t)wide;
    }
    return (int64_t)used;
}

int64_t f3_text(const uint8_t *text, size_t size, int32_t kind, uint8_t *out, size_t room) {
    return kind < 3 ? normal(text, size, kind, out, room) : whole_case(text, size, kind == 4, out, room);
}
