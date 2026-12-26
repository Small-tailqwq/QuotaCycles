#ifndef HQ_WINHTTP_SHIM_H
#define HQ_WINHTTP_SHIM_H

#include <stddef.h>
#include <stdint.h>

// Return codes for hq_http_get / hq_probe_local_proxy / hq_parse_loopback_proxy.
enum {
    HQ_HTTP_OK                   = 0,
    HQ_HTTP_ERR_BAD_ARG          = -1,
    HQ_HTTP_ERR_BAD_URL          = -2,
    HQ_HTTP_ERR_PROXY_REQUIRED   = -3,
    HQ_HTTP_ERR_OPEN             = -4,
    HQ_HTTP_ERR_CONNECT          = -5,
    HQ_HTTP_ERR_REQUEST          = -6,
    HQ_HTTP_ERR_SEND             = -7,
    HQ_HTTP_ERR_RESPONSE         = -8,
    HQ_HTTP_ERR_TOO_LARGE        = -9,
    HQ_HTTP_ERR_REDIRECT_BLOCKED = -10,
    HQ_HTTP_ERR_TIMEOUT          = -11,
};

// Proxy modes:
//   0 = StrictLocalProxy (DEFAULT): only allow local loopback proxy (127.0.0.1 / localhost / [::1]:1..65535).
//       Fails closed with HQ_HTTP_ERR_PROXY_REQUIRED without dialing if DIRECT or non-loopback.
//   1 = AutoDirect: WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY with direct fallback.
int32_t hq_http_get(
    const uint8_t *url_ptr, size_t url_len,
    const uint8_t *headers_ptr, size_t headers_len,
    uint32_t proxy_mode,
    uint32_t timeout_ms,
    uint64_t max_bytes,
    uint32_t *out_status,
    uint8_t *out_body_ptr, size_t out_body_cap,
    uint64_t *out_body_len,
    uint32_t *out_retry_after_sec,
    uint32_t *out_win32_err
);

// Non-network check: resolves system proxy for `url` and validates whether a local loopback proxy exists.
// Returns HQ_HTTP_OK and writes canonical "host:port" to out_proxy_ptr if loopback proxy is active;
// otherwise returns HQ_HTTP_ERR_PROXY_REQUIRED.
int32_t hq_probe_local_proxy(
    const uint8_t *url_ptr, size_t url_len,
    uint8_t *out_proxy_ptr, size_t out_proxy_cap,
    uint64_t *out_proxy_len
);

// Pure helper: parses a WinHTTP proxy string (e.g. "127.0.0.1:7890" or "http=127.0.0.1:7890;https=localhost:7897")
// and extracts the first valid loopback proxy into out_proxy_ptr ("host:port").
int32_t hq_parse_loopback_proxy(
    const uint8_t *raw_ptr, size_t raw_len,
    uint8_t *out_proxy_ptr, size_t out_proxy_cap,
    uint64_t *out_proxy_len
);

// Check whether a Windows process ID is currently alive (1 = alive, 0 = not running/inaccessible).
int32_t hq_pid_is_alive(uint32_t pid);

// Loopback-only HTTP/HTTPS JSON POST to 127.0.0.1:<port> (used for local Antigravity LanguageServer RPC).
// Always bypasses system proxy (WINHTTP_ACCESS_TYPE_NO_PROXY) and only relaxes TLS verification
// for self-signed loopback certs when use_https != 0.
int32_t hq_http_post_local(
    uint32_t port,
    uint32_t use_https,
    const uint8_t *path_ptr, size_t path_len,
    const uint8_t *csrf_ptr, size_t csrf_len,
    const uint8_t *body_ptr, size_t body_len,
    uint32_t timeout_ms,
    uint64_t max_bytes,
    uint32_t *out_status,
    uint8_t *out_body_ptr, size_t out_body_cap,
    uint64_t *out_body_len,
    uint32_t *out_win32_err
);

#endif // HQ_WINHTTP_SHIM_H
