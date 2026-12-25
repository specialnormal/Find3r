/* HTTP over libcurl for one driver and many who wait. See http.c. */
#ifndef FIND3R_HTTP_H
#define FIND3R_HTTP_H

#include <stddef.h>
#include <stdint.h>

/* Requests at once. An id is the place of a request among them. */
#define F3_HTTP_SLOT 256

enum f3_http_phase {
    F3_HTTP_OPEN = 0,  /* on its way */
    F3_HTTP_HEAD = 1,  /* status and headers are here, and a body may follow */
    F3_HTTP_DONE = 2,  /* everything has arrived */
    F3_HTTP_LOST = 3,  /* it ended before that, and the request may have been carried out */
    F3_HTTP_SHUT = 4   /* it never reached the server */
};

struct f3_http_state {
    int32_t phase;
    int32_t status;
    int32_t code;       /* of curl, for the log */
    int32_t held;       /* bytes of the body that wait to be read */
};

int32_t f3_http_start(const char *trust);
int32_t f3_http_send(const uint8_t *method, size_t method_size, const uint8_t *url, size_t url_size,
                     const uint8_t *header, size_t header_size, const uint8_t *body, size_t body_size, int32_t kind);
int32_t f3_http_poll(int32_t millis, int32_t *ready, size_t ready_size);
void f3_http_wake(void);
int32_t f3_http_state(int32_t id, struct f3_http_state *out);
int32_t f3_http_header(int32_t id, uint8_t *out, size_t size);
int32_t f3_http_read(int32_t id, uint8_t *out, size_t size);
void f3_http_close(int32_t id);
int32_t f3_http_version(uint8_t *out, size_t size);

#endif
