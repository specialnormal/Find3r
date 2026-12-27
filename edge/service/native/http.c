/*
 * HTTP over libcurl. Its options are variadic and its answers come by callback, and Blood does neither, so both stay
 * here. Nothing is decided here: no retry, no redirect, no reading of what arrives.
 *
 * One thread, the driver, calls `f3_http_poll` again and again. Only it touches libcurl's handles, which is what
 * libcurl asks for. Everybody else changes a slot under `turn` and wakes the driver. `f3_http_poll` names the slots
 * where something has happened.
 *
 * A body to send belongs to the caller until `f3_http_close` has returned, so that 16 MiB are held once and not twice.
 */
#include "http.h"

#include <curl/curl.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
typedef SRWLOCK f3_lock;
typedef CONDITION_VARIABLE f3_bell;
static f3_lock turn = SRWLOCK_INIT;
static f3_bell bell = CONDITION_VARIABLE_INIT;
#define TAKE() AcquireSRWLockExclusive(&turn)
#define GIVE() ReleaseSRWLockExclusive(&turn)
#define WAIT() SleepConditionVariableSRW(&bell, &turn, INFINITE, 0)
#define RING() WakeAllConditionVariable(&bell)
#else
#include <pthread.h>
static pthread_mutex_t turn = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t bell = PTHREAD_COND_INITIALIZER;
#define TAKE() pthread_mutex_lock(&turn)
#define GIVE() pthread_mutex_unlock(&turn)
#define WAIT() pthread_cond_wait(&bell, &turn)
#define RING() pthread_cond_broadcast(&bell)
#endif

/* On Linux the library is looked for when the program starts. Debian marks its symbols with a version that no other
 * distribution knows, and a program linked there would not start elsewhere. */
#ifdef __linux__
#include <dlfcn.h>
#define EACH(use)                                                                                                       \
    use(curl_easy_init) use(curl_easy_setopt) use(curl_easy_getinfo) use(curl_easy_cleanup) use(curl_easy_pause)        \
    use(curl_multi_init) use(curl_multi_setopt) use(curl_multi_add_handle) use(curl_multi_remove_handle)                \
    use(curl_multi_perform) use(curl_multi_poll) use(curl_multi_wakeup) use(curl_multi_info_read)                       \
    use(curl_slist_append) use(curl_slist_free_all) use(curl_global_init)
#define DECLARE(name) static __typeof__(&name) name##_;
EACH(DECLARE)
#undef curl_easy_setopt
#undef curl_easy_getinfo
#undef curl_multi_setopt
#define curl_easy_init curl_easy_init_
#define curl_easy_setopt curl_easy_setopt_
#define curl_easy_getinfo curl_easy_getinfo_
#define curl_easy_cleanup curl_easy_cleanup_
#define curl_easy_pause curl_easy_pause_
#define curl_multi_init curl_multi_init_
#define curl_multi_setopt curl_multi_setopt_
#define curl_multi_add_handle curl_multi_add_handle_
#define curl_multi_remove_handle curl_multi_remove_handle_
#define curl_multi_perform curl_multi_perform_
#define curl_multi_poll curl_multi_poll_
#define curl_multi_wakeup curl_multi_wakeup_
#define curl_multi_info_read curl_multi_info_read_
#define curl_slist_append curl_slist_append_
#define curl_slist_free_all curl_slist_free_all_
#define curl_global_init curl_global_init_
#endif

/* A body that nobody reads stops here. It is one part of a large transfer's budget, not all of it. */
#define HELD (1024 * 1024)
/* Headers of one answer. S3 allows 8 KB, and a proxy adds some. */
#define HEADER (256 * 1024)
#define CONNECT_SECOND 30L
/* `CURLOPT_QUICK_EXIT` by its number: Linux is built with older headers than the library that is found there. */
#define QUICK_EXIT ((CURLoption)322)

struct store {
    uint8_t *byte;
    size_t from, size, room;
};

enum life { FREE = 0, ASKED, RUNNING, ENDING, ENDED };

struct slot {
    enum life life;
    CURL *easy;
    struct curl_slist *list;
    char *method, *url;
    const uint8_t *body;
    size_t body_size, body_sent;
    /* `over`: the driver has let go of `easy` and written the outcome, and touches this slot no more. */
    int kind, trusted, paused, resume, told, over;
    struct store header, answer;
    struct f3_http_state state;
};

static struct slot slot[F3_HTTP_SLOT];
static CURLM *multi;
static char *extra;

static int keep(struct store *store, const void *byte, size_t size, size_t most) {
    if (size > most || store->size - store->from > most - size) return -1;
    if (store->from > 0 && store->room - store->size < size) {
        memmove(store->byte, store->byte + store->from, store->size - store->from);
        store->size -= store->from;
        store->from = 0;
    }
    if (store->room - store->size < size) {
        size_t room = store->room ? store->room : 4096;
        while (room - store->size < size) room *= 2;
        uint8_t *grown = realloc(store->byte, room);
        if (!grown) return -1;
        store->byte = grown;
        store->room = room;
    }
    memcpy(store->byte + store->size, byte, size);
    store->size += size;
    return 0;
}
static void drop(struct store *store) {
    free(store->byte);
    memset(store, 0, sizeof *store);
}

static char *text_of(const uint8_t *byte, size_t size) {
    if (memchr(byte, 0, size)) return NULL;
    char *text = malloc(size + 1);
    if (!text) return NULL;
    memcpy(text, byte, size);
    text[size] = 0;
    return text;
}

static size_t on_header(char *byte, size_t one, size_t count, void *given) {
    struct slot *own = given;
    size_t size = one * count;
    TAKE();
    /* Trailers come here too, after the body. Nobody asked for one, and whoever reads the head now must find it whole. */
    if (own->state.phase != F3_HTTP_OPEN) {
        GIVE();
        return size;
    }
    /* An interim answer such as 100 begins like the last one, which then replaces it. */
    if (size >= 5 && memcmp(byte, "HTTP/", 5) == 0) own->header.size = own->header.from = 0;
    int bad = keep(&own->header, byte, size, HEADER);
    if (!bad && size <= 2) {
        long status = 0;
        curl_easy_getinfo(own->easy, CURLINFO_RESPONSE_CODE, &status);
        if (status >= 200) {
            own->state.status = (int32_t)status;
            own->state.phase = F3_HTTP_HEAD;
            own->told = 1;
        }
    }
    GIVE();
    return bad ? 0 : size;
}

static size_t on_body(char *byte, size_t one, size_t count, void *given) {
    struct slot *own = given;
    size_t size = one * count;
    size_t done = size;
    TAKE();
    if (own->answer.size - own->answer.from >= HELD) {
        own->paused = 1;
        done = CURL_WRITEFUNC_PAUSE;
    } else if (keep(&own->answer, byte, size, HELD + size)) {
        done = 0;
    }
    own->told = 1;
    GIVE();
    return done;
}

static size_t on_send(char *to, size_t one, size_t count, void *given) {
    struct slot *own = given;
    size_t rest = own->body_size - own->body_sent;
    size_t size = one * count < rest ? one * count : rest;
    if (size) memcpy(to, own->body + own->body_sent, size);
    own->body_sent += size;
    return size;
}
static int on_seek(void *given, curl_off_t offset, int origin) {
    struct slot *own = given;
    if (origin != SEEK_SET || offset < 0 || (size_t)offset > own->body_size) return CURL_SEEKFUNC_FAIL;
    /* The same bytes to the same server only before any of them were sent. Later it would be a second request. */
    if (own->body_sent > 0) return CURL_SEEKFUNC_FAIL;
    own->body_sent = (size_t)offset;
    return CURL_SEEKFUNC_OK;
}

#define SET(option, value)                                                                                              \
    if (curl_easy_setopt(easy, option, value) != CURLE_OK) return -1

/* `kind` has 1 for a request that may change something. */
static int prepare(struct slot *own) {
    CURL *easy = own->easy;
    SET(CURLOPT_PRIVATE, own);
    SET(CURLOPT_URL, own->url);
    SET(CURLOPT_PATH_AS_IS, 1L);
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    SET(CURLOPT_HTTP_CONTENT_DECODING, 0L);
    SET(CURLOPT_CONNECTTIMEOUT, CONNECT_SECOND);
    SET(CURLOPT_TCP_KEEPALIVE, 1L);
    /* Otherwise the end of a request waits for its lookup of a name, and the driver with everybody else's requests too.
     * A library before 7.87 does not know it, which is no harm. */
    (void)curl_easy_setopt(easy, QUICK_EXIT, 1L);
    SET(CURLOPT_HTTPHEADER, own->list);
    SET(CURLOPT_HEADERFUNCTION, on_header);
    SET(CURLOPT_HEADERDATA, own);
    SET(CURLOPT_WRITEFUNCTION, on_body);
    SET(CURLOPT_WRITEDATA, own);
    /* Nobody asked for a proxy's password or a cookie to be found on this computer. */
    SET(CURLOPT_NETRC, (long)CURL_NETRC_IGNORED);
#if LIBCURL_VERSION_NUM >= 0x075500
    SET(CURLOPT_PROTOCOLS_STR, "http,https");
#else
    SET(CURLOPT_PROTOCOLS, (long)(CURLPROTO_HTTP | CURLPROTO_HTTPS));
#endif
#ifdef CURLSSLOPT_REVOKE_BEST_EFFORT
    SET(CURLOPT_SSL_OPTIONS, (long)CURLSSLOPT_REVOKE_BEST_EFFORT);
#endif
    if (own->trusted) SET(CURLOPT_CAINFO, extra);
    if (own->kind & 1) {
        /* libcurl sends a request again by itself when a used connection turns out to be dead. A change must not be
         * sent twice, so it gets a connection of its own, which nobody uses after it either. */
        SET(CURLOPT_FRESH_CONNECT, 1L);
        SET(CURLOPT_FORBID_REUSE, 1L);
    }
    if (strcmp(own->method, "HEAD") == 0) {
        SET(CURLOPT_NOBODY, 1L);
    } else if (own->body) {
        SET(CURLOPT_UPLOAD, 1L);
        SET(CURLOPT_READFUNCTION, on_send);
        SET(CURLOPT_READDATA, own);
        SET(CURLOPT_SEEKFUNCTION, on_seek);
        SET(CURLOPT_SEEKDATA, own);
        SET(CURLOPT_INFILESIZE_LARGE, (curl_off_t)own->body_size);
        SET(CURLOPT_CUSTOMREQUEST, own->method);
    } else {
        SET(CURLOPT_CUSTOMREQUEST, own->method);
    }
    return 0;
}

static int32_t phase_of(CURLcode code) {
    switch (code) {
    case CURLE_OK:
        return F3_HTTP_DONE;
    case CURLE_UNSUPPORTED_PROTOCOL:
    case CURLE_URL_MALFORMAT:
    case CURLE_COULDNT_RESOLVE_PROXY:
    case CURLE_COULDNT_RESOLVE_HOST:
    case CURLE_COULDNT_CONNECT:
    case CURLE_SSL_CONNECT_ERROR:
    case CURLE_PEER_FAILED_VERIFICATION:
    case CURLE_SSL_CACERT_BADFILE:
    case CURLE_SSL_ISSUER_ERROR:
    case CURLE_SSL_CERTPROBLEM:
    case CURLE_SSL_CIPHER:
        return F3_HTTP_SHUT;
    default:
        return F3_HTTP_LOST;
    }
}

/* By the driver, with `turn` taken. */
static void begin(struct slot *own) {
    own->easy = curl_easy_init();
    own->life = RUNNING;
    if (own->easy && prepare(own) == 0 && curl_multi_add_handle(multi, own->easy) == CURLM_OK) return;
    if (own->easy) curl_easy_cleanup(own->easy);
    own->easy = NULL;
    own->state.phase = F3_HTTP_SHUT;
    own->told = own->over = 1;
}

/* By the driver, without `turn`: libcurl may call back. */
static void release(struct slot *own) {
    if (!own->easy) return;
    curl_multi_remove_handle(multi, own->easy);
    curl_easy_cleanup(own->easy);
    own->easy = NULL;
}

/* Once, before the driver. `trust` names a file of more certificates, or is empty. */
int32_t f3_http_start(const uint8_t *trust, size_t trust_size) {
#ifdef __linux__
    void *library = dlopen("libcurl.so.4", RTLD_NOW | RTLD_LOCAL);
    if (!library) library = dlopen("libcurl-gnutls.so.4", RTLD_NOW | RTLD_LOCAL);
    if (!library) return -2;
#undef curl_easy_init
#undef curl_easy_setopt
#undef curl_easy_getinfo
#undef curl_easy_cleanup
#undef curl_easy_pause
#undef curl_multi_init
#undef curl_multi_setopt
#undef curl_multi_add_handle
#undef curl_multi_remove_handle
#undef curl_multi_perform
#undef curl_multi_poll
#undef curl_multi_wakeup
#undef curl_multi_info_read
#undef curl_slist_append
#undef curl_slist_free_all
#undef curl_global_init
#define FIND(name)                                                                                                      \
    name##_ = (__typeof__(name##_))dlsym(library, #name);                                                              \
    if (!name##_) return -2;
    EACH(FIND)
    if (curl_global_init_(CURL_GLOBAL_DEFAULT) != CURLE_OK) return -1;
    multi = curl_multi_init_();
    if (!multi) return -1;
    curl_multi_setopt_(multi, CURLMOPT_PIPELINING, (long)CURLPIPE_NOTHING);
#else
    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return -1;
    multi = curl_multi_init();
    if (!multi) return -1;
    curl_multi_setopt(multi, CURLMOPT_PIPELINING, (long)CURLPIPE_NOTHING);
#endif
    if (trust_size > 0) {
        extra = text_of(trust, trust_size);
        if (!extra) return -1;
    }
    return 0;
}
#ifdef __linux__
#define curl_easy_init curl_easy_init_
#define curl_easy_getinfo curl_easy_getinfo_
#define curl_easy_cleanup curl_easy_cleanup_
#define curl_easy_pause curl_easy_pause_
#define curl_multi_add_handle curl_multi_add_handle_
#define curl_multi_remove_handle curl_multi_remove_handle_
#define curl_multi_perform curl_multi_perform_
#define curl_multi_poll curl_multi_poll_
#define curl_multi_wakeup curl_multi_wakeup_
#define curl_multi_info_read curl_multi_info_read_
#define curl_slist_append curl_slist_append_
#define curl_slist_free_all curl_slist_free_all_
#endif

/* `header` has one line for each, "name: value", divided by line feeds. Gives the id, or less than 0 without room. */
int32_t f3_http_send(const uint8_t *method, size_t method_size, const uint8_t *url, size_t url_size,
                     const uint8_t *header, size_t header_size, const uint8_t *body, size_t body_size, int32_t kind) {
    struct slot made = {.life = ASKED, .kind = kind};
    made.method = text_of(method, method_size);
    made.url = text_of(url, url_size);
    int bad = !made.method || !made.url;
    /* Whatever libcurl would add by itself is not signed, or was not asked for. */
    static const char *const never[] = {"Expect:", "Accept:", "Content-Type:", "User-Agent: Find3r", NULL};
    int typed = 0;
    for (size_t at = 0; !bad && at < header_size;) {
        const uint8_t *end = memchr(header + at, '\n', header_size - at);
        size_t size = end ? (size_t)(end - header - at) : header_size - at;
        char *line = text_of(header + at, size);
        if (line && strncmp(line, "content-type:", 13) == 0) typed = 1;
        /* "name:" would remove a header. libcurl writes an empty one for "name;". */
        if (line && size > 1) {
            char *colon = strchr(line, ':');
            if (colon && strspn(colon + 1, " ") == strlen(colon + 1)) {
                colon[0] = ';';
                colon[1] = 0;
            }
        }
        struct curl_slist *list = line ? curl_slist_append(made.list, line) : NULL;
        free(line);
        if (list) made.list = list;
        else bad = 1;
        at += size + 1;
    }
    for (int i = 0; !bad && never[i]; i++) {
        if (i == 2 && typed) continue;
        struct curl_slist *list = curl_slist_append(made.list, never[i]);
        if (list) made.list = list;
        else bad = 1;
    }
    if (kind & 2) {
        /* An empty body is a body, and its length is said. */
        static const uint8_t none = 0;
        made.body = body_size ? body : &none;
        made.body_size = body_size;
    }
    int32_t id = -1;
    if (!bad) {
        TAKE();
        for (int i = 0; i < F3_HTTP_SLOT && id < 0; i++)
            if (slot[i].life == FREE) id = i;
        if (id >= 0) slot[id] = made;
        GIVE();
    }
    if (id < 0) {
        curl_slist_free_all(made.list);
        free(made.method);
        free(made.url);
        return -1;
    }
    curl_multi_wakeup(multi);
    return id;
}

/* The driver's turn. Writes the ids where something has happened and gives their count. */
int32_t f3_http_poll(int32_t millis, int32_t *ready, size_t ready_size) {
    int running = 0;
    int32_t count = 0;
    CURLMsg *message;
    curl_multi_poll(multi, NULL, 0, millis, NULL);
    for (int i = 0; i < F3_HTTP_SLOT; i++) {
        struct slot *own = &slot[i];
        TAKE();
        if (own->life == ASKED) begin(own);
        int ending = own->life == ENDING;
        /* Only the driver lets go of a handle, so this one stays good without the lock. The slot may not. */
        CURL *resume = own->life == RUNNING && own->resume ? own->easy : NULL;
        if (resume) own->resume = own->paused = 0;
        GIVE();
        if (resume) curl_easy_pause(resume, CURLPAUSE_CONT);
        if (!ending) continue;
        release(own);
        TAKE();
        own->life = ENDED;
        RING();
        GIVE();
    }
    curl_multi_perform(multi, &running);
    while ((message = curl_multi_info_read(multi, &running))) {
        if (message->msg != CURLMSG_DONE) continue;
        CURL *easy = message->easy_handle;
        CURLcode code = message->data.result;
        struct slot *own = NULL;
        curl_easy_getinfo(easy, CURLINFO_PRIVATE, (char **)&own);
        if (!own) continue;
        release(own);
        TAKE();
        if (own->life == RUNNING && code == CURLE_PEER_FAILED_VERIFICATION && extra && !own->trusted) {
            /* Nothing was sent yet. The system does not know the server, but the file may. */
            own->trusted = 1;
            begin(own);
        } else {
            own->state.code = (int32_t)code;
            own->state.phase = phase_of(code);
            own->told = own->over = 1;
        }
        GIVE();
    }
    TAKE();
    for (int i = 0; i < F3_HTTP_SLOT && (size_t)count < ready_size; i++) {
        if (!slot[i].told) continue;
        slot[i].told = 0;
        if (slot[i].life == RUNNING) ready[count++] = i;
    }
    GIVE();
    return count;
}

void f3_http_wake(void) {
    curl_multi_wakeup(multi);
}

static struct slot *slot_of(int32_t id) {
    return id >= 0 && id < F3_HTTP_SLOT && slot[id].life != FREE ? &slot[id] : NULL;
}

/* Fills `out` with the phase, the status, libcurl's code, and the bytes of the body that wait to be read. */
int32_t f3_http_state(int32_t id, int32_t *out, size_t room) {
    if (room < 4) return -1;
    TAKE();
    struct slot *own = slot_of(id);
    if (own) {
        out[0] = own->state.phase;
        out[1] = own->state.status;
        out[2] = own->state.code;
        out[3] = (int32_t)(own->answer.size - own->answer.from);
    }
    GIVE();
    return own ? 0 : -1;
}

/* The status line and the headers as they came. Gives their size, also when `out` is too small for them. */
int32_t f3_http_header(int32_t id, uint8_t *out, size_t size) {
    int32_t all = -1;
    TAKE();
    struct slot *own = slot_of(id);
    if (own) {
        all = (int32_t)own->header.size;
        if (own->header.size <= size && own->header.size) memcpy(out, own->header.byte, own->header.size);
    }
    GIVE();
    return all;
}

/* Takes what has arrived of the body, up to `size`. 0 says that nothing waits now, and the phase whether more comes. */
int32_t f3_http_read(int32_t id, uint8_t *out, size_t size) {
    int32_t taken = -1;
    int wake = 0;
    TAKE();
    struct slot *own = slot_of(id);
    if (own) {
        size_t held = own->answer.size - own->answer.from;
        size_t some = held < size ? held : size;
        if (some) memcpy(out, own->answer.byte + own->answer.from, some);
        own->answer.from += some;
        if (own->answer.from == own->answer.size) own->answer.from = own->answer.size = 0;
        taken = (int32_t)some;
        if (own->paused && held - some < HELD / 2) wake = own->resume = 1;
    }
    GIVE();
    if (wake) curl_multi_wakeup(multi);
    return taken;
}

/* Ends a request wherever it is and gives its place back. The driver must be running. */
void f3_http_close(int32_t id) {
    TAKE();
    struct slot *own = slot_of(id);
    if (!own || own->life == ENDING || own->life == ENDED) {
        GIVE();
        return;
    }
    /* `easy` belongs to the driver, which may have let go of it and be about to write how the request ended. */
    if (own->life == RUNNING && !own->over) {
        own->life = ENDING;
        curl_multi_wakeup(multi);
        while (own->life != ENDED) WAIT();
    }
    curl_slist_free_all(own->list);
    free(own->method);
    free(own->url);
    drop(&own->header);
    drop(&own->answer);
    memset(own, 0, sizeof *own);
    GIVE();
}
