/*
 * The few operations of Find3r over TF-PSA-Crypto, as plain functions over bytes. Every one gives 0 or less than 0.
 * The library keeps keys in a table that it does not guard by itself, so whatever uses a key takes turns.
 */
#include <limits.h>
#include <stdint.h>
#include <string.h>

#include <psa/crypto.h>

#ifdef _WIN32
#include <windows.h>
static SRWLOCK turn = SRWLOCK_INIT;
#define TAKE() AcquireSRWLockExclusive(&turn)
#define GIVE() ReleaseSRWLockExclusive(&turn)
#else
#include <pthread.h>
static pthread_mutex_t turn = PTHREAD_MUTEX_INITIALIZER;
#define TAKE() pthread_mutex_lock(&turn)
#define GIVE() pthread_mutex_unlock(&turn)
#endif

#define KEY_SIZE 32
#define NONCE_SIZE 12
#define TAG_SIZE 16
#define SUM_SIZE 32
#define SEALED PSA_ALG_GCM
#define SIGNED PSA_ALG_HMAC(PSA_ALG_SHA_256)

static int32_t said(psa_status_t status) {
    return status == PSA_SUCCESS ? 0 : -1;
}

/* Before anything else. The library does not guard its own start, and a second one does nothing. */
int32_t f3_crypto_start(void) {
    TAKE();
    psa_status_t status = psa_crypto_init();
    GIVE();
    return said(status);
}

int32_t f3_random(uint8_t *out, size_t size) {
    TAKE();
    psa_status_t status = psa_generate_random(out, size);
    GIVE();
    return said(status);
}

static psa_status_t import(const uint8_t *key, size_t size, psa_key_type_t type, psa_key_usage_t usage,
                           psa_algorithm_t algorithm, mbedtls_svc_key_id_t *id) {
    psa_key_attributes_t attribute = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attribute, type);
    psa_set_key_usage_flags(&attribute, usage);
    psa_set_key_algorithm(&attribute, algorithm);
    return psa_import_key(&attribute, key, size, id);
}

/* `out` holds the plain bytes and a tag of 16 more. */
int32_t f3_seal(const uint8_t *key, size_t key_size, const uint8_t *nonce, size_t nonce_size, const uint8_t *with,
                size_t with_size, const uint8_t *plain, size_t plain_size, uint8_t *out, size_t out_size) {
    if (key_size != KEY_SIZE || nonce_size != NONCE_SIZE || plain_size > SIZE_MAX - TAG_SIZE ||
        out_size != plain_size + TAG_SIZE)
        return -1;
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    size_t written = 0;
    TAKE();
    psa_status_t status = import(key, key_size, PSA_KEY_TYPE_AES, PSA_KEY_USAGE_ENCRYPT, SEALED, &id);
    if (status == PSA_SUCCESS)
        status = psa_aead_encrypt(id, SEALED, nonce, nonce_size, with, with_size, plain, plain_size, out, out_size,
                                  &written);
    psa_destroy_key(id);
    GIVE();
    return status == PSA_SUCCESS && written == out_size ? 0 : -1;
}

/* Nothing but zeros is left in `out` when the tag does not fit. */
int32_t f3_open(const uint8_t *key, size_t key_size, const uint8_t *nonce, size_t nonce_size, const uint8_t *with,
                size_t with_size, const uint8_t *sealed, size_t sealed_size, uint8_t *out, size_t out_size) {
    if (key_size != KEY_SIZE || nonce_size != NONCE_SIZE || sealed_size < TAG_SIZE ||
        out_size != sealed_size - TAG_SIZE)
        return -1;
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    size_t written = 0;
    TAKE();
    psa_status_t status = import(key, key_size, PSA_KEY_TYPE_AES, PSA_KEY_USAGE_DECRYPT, SEALED, &id);
    if (status == PSA_SUCCESS)
        status = psa_aead_decrypt(id, SEALED, nonce, nonce_size, with, with_size, sealed, sealed_size, out, out_size,
                                  &written);
    psa_destroy_key(id);
    GIVE();
    if (status == PSA_SUCCESS && written == out_size) return 0;
    if (out_size > 0) memset(out, 0, out_size);
    return -1;
}

int32_t f3_hmac(const uint8_t *key, size_t key_size, const uint8_t *text, size_t text_size, uint8_t *out,
                size_t out_size) {
    /* The library takes no empty key, while HMAC knows one: as good as a zero. */
    static const uint8_t zero = 0;
    if (out_size != SUM_SIZE) return -1;
    if (key_size == 0) {
        key = &zero;
        key_size = 1;
    }
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    size_t written = 0;
    TAKE();
    psa_status_t status = import(key, key_size, PSA_KEY_TYPE_HMAC, PSA_KEY_USAGE_SIGN_MESSAGE, SIGNED, &id);
    if (status == PSA_SUCCESS)
        status = psa_mac_compute(id, SIGNED, text, text_size, out, out_size, &written);
    psa_destroy_key(id);
    GIVE();
    return status == PSA_SUCCESS && written == SUM_SIZE ? 0 : -1;
}

int32_t f3_hkdf(const uint8_t *key, size_t key_size, const uint8_t *salt, size_t salt_size, const uint8_t *info,
                size_t info_size, uint8_t *out, size_t out_size) {
    const psa_algorithm_t algorithm = PSA_ALG_HKDF(PSA_ALG_SHA_256);
    psa_key_derivation_operation_t work = PSA_KEY_DERIVATION_OPERATION_INIT;
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    TAKE();
    psa_status_t status = import(key, key_size, PSA_KEY_TYPE_DERIVE, PSA_KEY_USAGE_DERIVE, algorithm, &id);
    if (status == PSA_SUCCESS) status = psa_key_derivation_setup(&work, algorithm);
    if (status == PSA_SUCCESS)
        status = psa_key_derivation_input_bytes(&work, PSA_KEY_DERIVATION_INPUT_SALT, salt, salt_size);
    if (status == PSA_SUCCESS) status = psa_key_derivation_input_key(&work, PSA_KEY_DERIVATION_INPUT_SECRET, id);
    if (status == PSA_SUCCESS)
        status = psa_key_derivation_input_bytes(&work, PSA_KEY_DERIVATION_INPUT_INFO, info, info_size);
    if (status == PSA_SUCCESS) status = psa_key_derivation_output_bytes(&work, out, out_size);
    psa_key_derivation_abort(&work);
    psa_destroy_key(id);
    GIVE();
    return said(status);
}

int32_t f3_sha256(const uint8_t *text, size_t size, uint8_t *out, size_t out_size) {
    size_t written = 0;
    if (out_size != SUM_SIZE) return -1;
    return said(psa_hash_compute(PSA_ALG_SHA_256, text, size, out, out_size, &written));
}

/* A sum over many pieces lives in a buffer of the caller, who frees it by finishing. */
size_t f3_sum_size(void) {
    return sizeof(psa_hash_operation_t);
}
int32_t f3_sum_start(uint8_t *state, size_t size) {
    psa_hash_operation_t fresh = PSA_HASH_OPERATION_INIT;
    if (size != sizeof fresh) return -1;
    psa_status_t status = psa_hash_setup(&fresh, PSA_ALG_SHA_256);
    memcpy(state, &fresh, sizeof fresh);
    return said(status);
}
int32_t f3_sum_add(uint8_t *state, size_t size, const uint8_t *text, size_t text_size) {
    psa_hash_operation_t work;
    if (size != sizeof work) return -1;
    memcpy(&work, state, sizeof work);
    psa_status_t status = psa_hash_update(&work, text, text_size);
    memcpy(state, &work, sizeof work);
    return said(status);
}
int32_t f3_sum_end(uint8_t *state, size_t size, uint8_t *out, size_t out_size) {
    psa_hash_operation_t work;
    size_t written = 0;
    if (size != sizeof work || out_size != SUM_SIZE) return -1;
    memcpy(&work, state, sizeof work);
    psa_status_t status = psa_hash_finish(&work, out, out_size, &written);
    memcpy(state, &work, sizeof work);
    return said(status);
}
