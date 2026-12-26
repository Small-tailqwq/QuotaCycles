#include "winhttp_shim.h"

#include <windows.h>
#include <winhttp.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

static bool has_embedded_nul(const uint8_t *p, size_t n) {
    for (size_t i = 0; i < n; i++) {
        if (p[i] == 0) return true;
    }
    return false;
}

static wchar_t *utf8_to_wide(const uint8_t *p, size_t n) {
    if (!p && n > 0) return NULL;
    if (n == 0) {
        wchar_t *empty = (wchar_t *)malloc(sizeof(wchar_t));
        if (empty) empty[0] = L'\0';
        return empty;
    }
    if (n > 65536 || has_embedded_nul(p, n)) return NULL;
    int need = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)p, (int)n, NULL, 0);
    if (need <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc(((size_t)need + 1) * sizeof(wchar_t));
    if (!w) return NULL;
    int written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)p, (int)n, w, need);
    if (written != need) {
        free(w);
        return NULL;
    }
    w[need] = L'\0';
    return w;
}

static bool ascii_ieq(const char *a, size_t a_len, const char *lit) {
    size_t b_len = strlen(lit);
    if (a_len != b_len) return false;
    for (size_t i = 0; i < a_len; i++) {
        char ca = a[i];
        char cb = lit[i];
        if (ca >= 'A' && ca <= 'Z') ca = (char)(ca + ('a' - 'A'));
        if (cb >= 'A' && cb <= 'Z') cb = (char)(cb + ('a' - 'A'));
        if (ca != cb) return false;
    }
    return true;
}

static bool validate_loopback_host_port(const char *s, size_t len, char *out_canon, size_t out_cap, size_t *out_len) {
    // Strip optional whitespace and optional "http://" / "https://" / "PROXY " prefix.
    while (len > 0 && (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n')) { s++; len--; }
    while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t' || s[len - 1] == '\r' || s[len - 1] == '\n')) { len--; }
    if (len == 0) return false;

    // Strip scheme prefix if present (e.g. "http://127.0.0.1:7890")
    if (len > 7 && ascii_ieq(s, 7, "http://")) {
        s += 7;
        len -= 7;
    } else if (len > 8 && ascii_ieq(s, 8, "https://")) {
        s += 8;
        len -= 8;
    } else if (len > 6 && ascii_ieq(s, 6, "proxy ")) {
        s += 6;
        len -= 6;
        while (len > 0 && (*s == ' ' || *s == '\t')) { s++; len--; }
    }
    // Strip trailing slash if any
    while (len > 0 && s[len - 1] == '/') len--;
    if (len == 0 || len > 128) return false;

    const char *host = s;
    size_t host_len = 0;
    const char *port_s = NULL;
    size_t port_len = 0;

    if (s[0] == '[') {
        const char *close = (const char *)memchr(s, ']', len);
        if (!close || (size_t)(close - s) + 2 >= len || close[1] != ':') return false;
        host = s;
        host_len = (size_t)(close - s) + 1; // includes [ and ]
        port_s = close + 2;
        port_len = len - host_len - 1;
    } else {
        const char *colon = (const char *)memchr(s, ':', len);
        if (!colon || colon == s || (size_t)(colon - s) + 1 >= len) return false;
        // Reject unbracketed multiple colons
        if (memchr(colon + 1, ':', len - (size_t)(colon - s) - 1) != NULL) return false;
        host = s;
        host_len = (size_t)(colon - s);
        port_s = colon + 1;
        port_len = len - host_len - 1;
    }

    bool is_loopback =
        ascii_ieq(host, host_len, "localhost") ||
        ascii_ieq(host, host_len, "127.0.0.1") ||
        ascii_ieq(host, host_len, "[::1]");
    if (!is_loopback) return false;

    if (port_len == 0 || port_len > 5) return false;
    uint32_t port = 0;
    for (size_t i = 0; i < port_len; i++) {
        if (port_s[i] < '0' || port_s[i] > '9') return false;
        port = port * 10u + (uint32_t)(port_s[i] - '0');
    }
    if (port < 1u || port > 65535u) return false;

    size_t need = host_len + 1 + port_len;
    if (need > out_cap) return false;
    for (size_t i = 0; i < host_len; i++) {
        char c = host[i];
        if (c >= 'A' && c <= 'Z') c = (char)(c + ('a' - 'A'));
        out_canon[i] = c;
    }
    out_canon[host_len] = ':';
    memcpy(out_canon + host_len + 1, port_s, port_len);
    *out_len = need;
    return true;
}

// Parse WinHTTP proxy list (";"- or whitespace-separated, optionally "https=..." / "http=...").
// Prefers an explicit "https=" loopback entry, then unscoped loopback entry, then "http=".
int32_t hq_parse_loopback_proxy(
    const uint8_t *raw_ptr, size_t raw_len,
    uint8_t *out_proxy_ptr, size_t out_proxy_cap,
    uint64_t *out_proxy_len
) {
    if (!out_proxy_len) return HQ_HTTP_ERR_BAD_ARG;
    *out_proxy_len = 0;
    if (!raw_ptr || raw_len == 0 || !out_proxy_ptr || out_proxy_cap == 0) {
        return HQ_HTTP_ERR_PROXY_REQUIRED;
    }
    if (raw_len > 4096 || has_embedded_nul(raw_ptr, raw_len)) {
        return HQ_HTTP_ERR_PROXY_REQUIRED;
    }

    char best[160];
    size_t best_len = 0;
    int best_prio = 0; // 3 = https=, 2 = unscoped, 1 = http=

    const char *p = (const char *)raw_ptr;
    size_t i = 0;
    while (i < raw_len) {
        while (i < raw_len && (p[i] == ';' || p[i] == ' ' || p[i] == '\t' || p[i] == ',')) i++;
        if (i >= raw_len) break;
        size_t start = i;
        while (i < raw_len && p[i] != ';' && p[i] != ',') i++;
        size_t tok_len = i - start;
        const char *tok = p + start;

        // Trim token
        while (tok_len > 0 && (*tok == ' ' || *tok == '\t')) { tok++; tok_len--; }
        while (tok_len > 0 && (tok[tok_len - 1] == ' ' || tok[tok_len - 1] == '\t')) tok_len--;
        if (tok_len == 0) continue;

        if (ascii_ieq(tok, tok_len, "direct")) continue;

        int prio = 2;
        const char *eq = (const char *)memchr(tok, '=', tok_len);
        const char *val = tok;
        size_t val_len = tok_len;
        if (eq) {
            size_t scheme_len = (size_t)(eq - tok);
            val = eq + 1;
            val_len = tok_len - scheme_len - 1;
            if (ascii_ieq(tok, scheme_len, "https")) {
                prio = 3;
            } else if (ascii_ieq(tok, scheme_len, "http")) {
                prio = 1;
            } else {
                // Ignore socks=/ftp= for WinHTTP HTTPS proxy selection
                continue;
            }
        }

        char cand[160];
        size_t cand_len = 0;
        if (validate_loopback_host_port(val, val_len, cand, sizeof(cand), &cand_len)) {
            if (prio > best_prio) {
                memcpy(best, cand, cand_len);
                best_len = cand_len;
                best_prio = prio;
            }
        }
    }

    if (best_prio == 0 || best_len == 0 || best_len > out_proxy_cap) {
        return HQ_HTTP_ERR_PROXY_REQUIRED;
    }
    memcpy(out_proxy_ptr, best, best_len);
    *out_proxy_len = (uint64_t)best_len;
    return HQ_HTTP_OK;
}

static int32_t resolve_system_loopback_proxy(const wchar_t *wurl, char *out_utf8, size_t out_cap, size_t *out_len) {
    *out_len = 0;
    WINHTTP_CURRENT_USER_IE_PROXY_CONFIG ie;
    memset(&ie, 0, sizeof(ie));
    if (!WinHttpGetIEProxyConfigForCurrentUser(&ie)) {
        return HQ_HTTP_ERR_PROXY_REQUIRED;
    }

    int32_t rc = HQ_HTTP_ERR_PROXY_REQUIRED;

    // 1) PAC / WPAD auto-config if configured
    if (ie.lpszAutoConfigUrl != NULL || ie.fAutoDetect) {
        HINTERNET hTmp = WinHttpOpen(L"HemoQuota/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                     WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (hTmp) {
            WINHTTP_AUTOPROXY_OPTIONS opts;
            memset(&opts, 0, sizeof(opts));
            opts.fAutoLogonIfChallenged = FALSE;
            if (ie.lpszAutoConfigUrl != NULL) {
                opts.dwFlags = WINHTTP_AUTOPROXY_CONFIG_URL;
                opts.lpszAutoConfigUrl = ie.lpszAutoConfigUrl;
            } else {
                opts.dwFlags = WINHTTP_AUTOPROXY_AUTO_DETECT;
                opts.dwAutoDetectFlags = WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
            }
            WINHTTP_PROXY_INFO pinfo;
            memset(&pinfo, 0, sizeof(pinfo));
            if (WinHttpGetProxyForUrl(hTmp, wurl, &opts, &pinfo)) {
                if (pinfo.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY && pinfo.lpszProxy != NULL) {
                    int n = WideCharToMultiByte(CP_UTF8, 0, pinfo.lpszProxy, -1, NULL, 0, NULL, NULL);
                    if (n > 1 && n <= 4096) {
                        char *buf = (char *)malloc((size_t)n);
                        if (buf) {
                            WideCharToMultiByte(CP_UTF8, 0, pinfo.lpszProxy, -1, buf, n, NULL, NULL);
                            uint64_t plen = 0;
                            rc = hq_parse_loopback_proxy((const uint8_t *)buf, (size_t)(n - 1),
                                                         (uint8_t *)out_utf8, out_cap, &plen);
                            if (rc == HQ_HTTP_OK) *out_len = (size_t)plen;
                            free(buf);
                        }
                    }
                }
                if (pinfo.lpszProxy) GlobalFree(pinfo.lpszProxy);
                if (pinfo.lpszProxyBypass) GlobalFree(pinfo.lpszProxyBypass);
            }
            WinHttpCloseHandle(hTmp);
        }
    }

    // 2) Manual IE / Windows system proxy
    if (rc != HQ_HTTP_OK && ie.lpszProxy != NULL) {
        int n = WideCharToMultiByte(CP_UTF8, 0, ie.lpszProxy, -1, NULL, 0, NULL, NULL);
        if (n > 1 && n <= 4096) {
            char *buf = (char *)malloc((size_t)n);
            if (buf) {
                WideCharToMultiByte(CP_UTF8, 0, ie.lpszProxy, -1, buf, n, NULL, NULL);
                uint64_t plen = 0;
                rc = hq_parse_loopback_proxy((const uint8_t *)buf, (size_t)(n - 1),
                                             (uint8_t *)out_utf8, out_cap, &plen);
                if (rc == HQ_HTTP_OK) *out_len = (size_t)plen;
                free(buf);
            }
        }
    }

    if (ie.lpszAutoConfigUrl) GlobalFree(ie.lpszAutoConfigUrl);
    if (ie.lpszProxy) GlobalFree(ie.lpszProxy);
    if (ie.lpszProxyBypass) GlobalFree(ie.lpszProxyBypass);
    return rc;
}

int32_t hq_probe_local_proxy(
    const uint8_t *url_ptr, size_t url_len,
    uint8_t *out_proxy_ptr, size_t out_proxy_cap,
    uint64_t *out_proxy_len
) {
    if (!url_ptr || url_len == 0 || !out_proxy_ptr || out_proxy_cap == 0 || !out_proxy_len) {
        return HQ_HTTP_ERR_BAD_ARG;
    }
    *out_proxy_len = 0;
    wchar_t *wurl = utf8_to_wide(url_ptr, url_len);
    if (!wurl) return HQ_HTTP_ERR_BAD_URL;
    size_t plen = 0;
    int32_t rc = resolve_system_loopback_proxy(wurl, (char *)out_proxy_ptr, out_proxy_cap, &plen);
    free(wurl);
    if (rc == HQ_HTTP_OK) *out_proxy_len = (uint64_t)plen;
    return rc;
}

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
) {
    if (out_status) *out_status = 0;
    if (out_body_len) *out_body_len = 0;
    if (out_retry_after_sec) *out_retry_after_sec = 0;
    if (out_win32_err) *out_win32_err = 0;

    if (!url_ptr || url_len == 0 || !out_status || !out_body_ptr || !out_body_len) {
        return HQ_HTTP_ERR_BAD_ARG;
    }
    if (timeout_ms == 0) timeout_ms = 8000u;
    if (max_bytes == 0) max_bytes = 131072u;
    size_t body_limit = (size_t)max_bytes;
    if (body_limit > out_body_cap) body_limit = out_body_cap;

    wchar_t *wurl = utf8_to_wide(url_ptr, url_len);
    if (!wurl) return HQ_HTTP_ERR_BAD_URL;

    URL_COMPONENTS uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    uc.dwHostNameLength = (DWORD)-1;
    uc.dwUrlPathLength = (DWORD)-1;
    uc.dwExtraInfoLength = (DWORD)-1;

    if (!WinHttpCrackUrl(wurl, 0, 0, &uc) || !uc.lpszHostName || uc.dwHostNameLength == 0) {
        if (out_win32_err) *out_win32_err = GetLastError();
        free(wurl);
        return HQ_HTTP_ERR_BAD_URL;
    }
    if (uc.nScheme != INTERNET_SCHEME_HTTPS) {
        free(wurl);
        return HQ_HTTP_ERR_BAD_URL;
    }

    // StrictLocalProxy (proxy_mode == 0): resolve & verify loopback proxy BEFORE opening any network handle.
    wchar_t *wproxy = NULL;
    if (proxy_mode == 0u) {
        char proxy_utf8[160];
        size_t proxy_len = 0;
        int32_t prc = resolve_system_loopback_proxy(wurl, proxy_utf8, sizeof(proxy_utf8), &proxy_len);
        if (prc != HQ_HTTP_OK) {
            free(wurl);
            return HQ_HTTP_ERR_PROXY_REQUIRED;
        }
        wproxy = utf8_to_wide((const uint8_t *)proxy_utf8, proxy_len);
        if (!wproxy) {
            free(wurl);
            return HQ_HTTP_ERR_PROXY_REQUIRED;
        }
    }

    wchar_t *whost = (wchar_t *)malloc(((size_t)uc.dwHostNameLength + 1) * sizeof(wchar_t));
    size_t path_total = (size_t)uc.dwUrlPathLength + (size_t)uc.dwExtraInfoLength;
    wchar_t *wpath = (wchar_t *)malloc((path_total + 2) * sizeof(wchar_t));
    if (!whost || !wpath) {
        free(whost); free(wpath); free(wproxy); free(wurl);
        return HQ_HTTP_ERR_OPEN;
    }
    memcpy(whost, uc.lpszHostName, (size_t)uc.dwHostNameLength * sizeof(wchar_t));
    whost[uc.dwHostNameLength] = L'\0';
    if (path_total == 0) {
        wpath[0] = L'/'; wpath[1] = L'\0';
    } else {
        size_t pos = 0;
        if (uc.lpszUrlPath && uc.dwUrlPathLength > 0) {
            memcpy(wpath + pos, uc.lpszUrlPath, (size_t)uc.dwUrlPathLength * sizeof(wchar_t));
            pos += (size_t)uc.dwUrlPathLength;
        }
        if (uc.lpszExtraInfo && uc.dwExtraInfoLength > 0) {
            memcpy(wpath + pos, uc.lpszExtraInfo, (size_t)uc.dwExtraInfoLength * sizeof(wchar_t));
            pos += (size_t)uc.dwExtraInfoLength;
        }
        wpath[pos] = L'\0';
    }

    HINTERNET hSession = NULL;
    HINTERNET hConnect = NULL;
    HINTERNET hRequest = NULL;
    wchar_t *wheaders = NULL;
    int32_t rc = HQ_HTTP_OK;

    if (proxy_mode == 0u) {
        hSession = WinHttpOpen(L"HemoQuota/1.0", WINHTTP_ACCESS_TYPE_NAMED_PROXY, wproxy, WINHTTP_NO_PROXY_BYPASS, 0);
    } else {
        hSession = WinHttpOpen(L"HemoQuota/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                               WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!hSession) {
            hSession = WinHttpOpen(L"HemoQuota/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                                   WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        }
    }
    if (!hSession) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_OPEN;
        goto cleanup;
    }

    WinHttpSetTimeouts(hSession, (int)timeout_ms, (int)timeout_ms, (int)timeout_ms, (int)timeout_ms);

    hConnect = WinHttpConnect(hSession, whost, uc.nPort, 0);
    if (!hConnect) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_CONNECT;
        goto cleanup;
    }

    hRequest = WinHttpOpenRequest(
        hConnect, L"GET", wpath, NULL, WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE | WINHTTP_FLAG_REFRESH
    );
    if (!hRequest) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_REQUEST;
        goto cleanup;
    }

    // Disallow automatic redirects so Bearer tokens can never leak cross-origin.
    DWORD redir = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(hRequest, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    // Always enforce Cache-Control: no-cache.
    WinHttpAddRequestHeaders(
        hRequest, L"Cache-Control: no-cache\r\nPragma: no-cache\r\n", (DWORD)-1,
        WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE
    );

    if (headers_ptr && headers_len > 0) {
        wheaders = utf8_to_wide(headers_ptr, headers_len);
        if (!wheaders) {
            rc = HQ_HTTP_ERR_BAD_ARG;
            goto cleanup;
        }
        WinHttpAddRequestHeaders(
            hRequest, wheaders, (DWORD)-1,
            WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE
        );
    }

    if (!WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0)) {
        DWORD err = GetLastError();
        if (out_win32_err) *out_win32_err = err;
        rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_SEND;
        goto cleanup;
    }

    if (!WinHttpReceiveResponse(hRequest, NULL)) {
        DWORD err = GetLastError();
        if (out_win32_err) *out_win32_err = err;
        rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
        goto cleanup;
    }

    DWORD status_code = 0;
    DWORD status_sz = sizeof(status_code);
    if (!WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &status_sz, WINHTTP_NO_HEADER_INDEX)) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_RESPONSE;
        goto cleanup;
    }
    *out_status = (uint32_t)status_code;

    // Reject 3xx redirects explicitly (token safety).
    if (status_code >= 300u && status_code < 400u) {
        rc = HQ_HTTP_ERR_REDIRECT_BLOCKED;
        goto cleanup;
    }

    // Best-effort numeric Retry-After header for HTTP 429 backoff.
    if (out_retry_after_sec) {
        wchar_t ra_buf[64];
        DWORD ra_sz = sizeof(ra_buf);
        if (WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_RETRY_AFTER,
                                WINHTTP_HEADER_NAME_BY_INDEX, ra_buf, &ra_sz, WINHTTP_NO_HEADER_INDEX)) {
            wchar_t *endp = NULL;
            unsigned long secs = wcstoul(ra_buf, &endp, 10);
            if (endp && endp != ra_buf) {
                if (secs > 3600ul) secs = 3600ul;
                *out_retry_after_sec = (uint32_t)secs;
            }
        }
    }

    size_t total = 0;
    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(hRequest, &avail)) {
            DWORD err = GetLastError();
            if (out_win32_err) *out_win32_err = err;
            rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
            goto cleanup;
        }
        if (avail == 0) break;
        if ((size_t)avail > body_limit - total) {
            rc = HQ_HTTP_ERR_TOO_LARGE;
            goto cleanup;
        }
        DWORD read_now = 0;
        if (!WinHttpReadData(hRequest, out_body_ptr + total, avail, &read_now)) {
            DWORD err = GetLastError();
            if (out_win32_err) *out_win32_err = err;
            rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
            goto cleanup;
        }
        if (read_now == 0) break;
        total += (size_t)read_now;
    }
    *out_body_len = (uint64_t)total;

cleanup:
    if (hRequest) WinHttpCloseHandle(hRequest);
    if (hConnect) WinHttpCloseHandle(hConnect);
    if (hSession) WinHttpCloseHandle(hSession);
    free(wheaders);
    free(whost);
    free(wpath);
    free(wproxy);
    free(wurl);
    return rc;
}

int32_t hq_pid_is_alive(uint32_t pid) {
    if (pid == 0u) return 0;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!h) {
        return (GetLastError() == ERROR_ACCESS_DENIED) ? 1 : 0;
    }
    DWORD code = 0;
    int32_t alive = 0;
    if (GetExitCodeProcess(h, &code) && code == STILL_ACTIVE) {
        alive = 1;
    }
    CloseHandle(h);
    return alive;
}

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
) {
    if (out_status) *out_status = 0;
    if (out_body_len) *out_body_len = 0;
    if (out_win32_err) *out_win32_err = 0;

    if (port < 1u || port > 65535u || !path_ptr || path_len == 0 || path_ptr[0] != '/' ||
        !out_status || !out_body_ptr || !out_body_len) {
        return HQ_HTTP_ERR_BAD_ARG;
    }
    if (timeout_ms == 0u) timeout_ms = 3000u;
    if (max_bytes == 0u) max_bytes = 524288u;
    size_t body_limit = (size_t)max_bytes;
    if (body_limit > out_body_cap) body_limit = out_body_cap;
    if (body_len > 65536u) return HQ_HTTP_ERR_BAD_ARG;

    wchar_t *wpath = utf8_to_wide(path_ptr, path_len);
    if (!wpath) return HQ_HTTP_ERR_BAD_URL;
    wchar_t *wcsrf = NULL;
    if (csrf_ptr && csrf_len > 0) {
        wcsrf = utf8_to_wide(csrf_ptr, csrf_len);
        if (!wcsrf) { free(wpath); return HQ_HTTP_ERR_BAD_ARG; }
    }

    HINTERNET hSession = NULL;
    HINTERNET hConnect = NULL;
    HINTERNET hRequest = NULL;
    wchar_t *wheaders = NULL;
    int32_t rc = HQ_HTTP_OK;

    hSession = WinHttpOpen(L"HemoQuota/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                           WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSession) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_OPEN;
        goto cleanup_local;
    }
    WinHttpSetTimeouts(hSession, (int)timeout_ms, (int)timeout_ms, (int)timeout_ms, (int)timeout_ms);

    hConnect = WinHttpConnect(hSession, L"127.0.0.1", (INTERNET_PORT)port, 0);
    if (!hConnect) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_CONNECT;
        goto cleanup_local;
    }

    DWORD flags = WINHTTP_FLAG_REFRESH | (use_https ? WINHTTP_FLAG_SECURE : 0u);
    hRequest = WinHttpOpenRequest(hConnect, L"POST", wpath, NULL, WINHTTP_NO_REFERER,
                                  WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hRequest) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_REQUEST;
        goto cleanup_local;
    }

    DWORD redir = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(hRequest, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    if (use_https) {
        // Strictly scoped to 127.0.0.1 local language server self-signed certificates.
        DWORD sec = SECURITY_FLAG_IGNORE_UNKNOWN_CA |
                    SECURITY_FLAG_IGNORE_CERT_CN_INVALID |
                    SECURITY_FLAG_IGNORE_CERT_DATE_INVALID |
                    SECURITY_FLAG_IGNORE_CERT_WRONG_USAGE;
        WinHttpSetOption(hRequest, WINHTTP_OPTION_SECURITY_FLAGS, &sec, sizeof(sec));
    }

    const wchar_t *base_hdr = L"Content-Type: application/json\r\nConnect-Protocol-Version: 1\r\n";
    if (wcsrf) {
        size_t hlen = wcslen(base_hdr) + wcslen(L"X-Codeium-Csrf-Token: ") + wcslen(wcsrf) + 4;
        wheaders = (wchar_t *)malloc(hlen * sizeof(wchar_t));
        if (!wheaders) { rc = HQ_HTTP_ERR_OPEN; goto cleanup_local; }
        wcscpy(wheaders, base_hdr);
        wcscat(wheaders, L"X-Codeium-Csrf-Token: ");
        wcscat(wheaders, wcsrf);
        wcscat(wheaders, L"\r\n");
    } else {
        WinHttpAddRequestHeaders(hRequest, base_hdr, (DWORD)-1,
                                 WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
    }
    if (wheaders) {
        WinHttpAddRequestHeaders(hRequest, wheaders, (DWORD)-1,
                                 WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
    }

    const void *send_ptr = (body_ptr && body_len > 0) ? (const void *)body_ptr : WINHTTP_NO_REQUEST_DATA;
    if (!WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                            (LPVOID)send_ptr, (DWORD)body_len, (DWORD)body_len, 0)) {
        DWORD err = GetLastError();
        if (out_win32_err) *out_win32_err = err;
        rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_SEND;
        goto cleanup_local;
    }

    if (!WinHttpReceiveResponse(hRequest, NULL)) {
        DWORD err = GetLastError();
        if (out_win32_err) *out_win32_err = err;
        rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
        goto cleanup_local;
    }

    DWORD status_code = 0;
    DWORD status_sz = sizeof(status_code);
    if (!WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &status_sz, WINHTTP_NO_HEADER_INDEX)) {
        if (out_win32_err) *out_win32_err = GetLastError();
        rc = HQ_HTTP_ERR_RESPONSE;
        goto cleanup_local;
    }
    *out_status = (uint32_t)status_code;

    size_t total = 0;
    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(hRequest, &avail)) {
            DWORD err = GetLastError();
            if (out_win32_err) *out_win32_err = err;
            rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
            goto cleanup_local;
        }
        if (avail == 0) break;
        if ((size_t)avail > body_limit - total) {
            rc = HQ_HTTP_ERR_TOO_LARGE;
            goto cleanup_local;
        }
        DWORD read_now = 0;
        if (!WinHttpReadData(hRequest, out_body_ptr + total, avail, &read_now)) {
            DWORD err = GetLastError();
            if (out_win32_err) *out_win32_err = err;
            rc = (err == ERROR_WINHTTP_TIMEOUT) ? HQ_HTTP_ERR_TIMEOUT : HQ_HTTP_ERR_RESPONSE;
            goto cleanup_local;
        }
        if (read_now == 0) break;
        total += (size_t)read_now;
    }
    *out_body_len = (uint64_t)total;

cleanup_local:
    if (hRequest) WinHttpCloseHandle(hRequest);
    if (hConnect) WinHttpCloseHandle(hConnect);
    if (hSession) WinHttpCloseHandle(hSession);
    free(wheaders);
    free(wcsrf);
    free(wpath);
    return rc;
}
