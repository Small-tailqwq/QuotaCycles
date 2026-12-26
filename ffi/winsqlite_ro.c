#include "winsqlite_ro.h"

#include <windows.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

enum {
    SQLITE_OK_CODE        = 0,
    SQLITE_ROW_CODE       = 100,
    SQLITE_DONE_CODE      = 101,
    SQLITE_OPEN_READONLY  = 0x00000001,
    SQLITE_OPEN_URI       = 0x00000040,
};

typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_close_v2)(sqlite3 *);
typedef int (*fn_busy_timeout)(sqlite3 *, int);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_bind_int64)(sqlite3_stmt *, int, int64_t);
typedef int (*fn_bind_double)(sqlite3_stmt *, int, double);
typedef int (*fn_step)(sqlite3_stmt *);
typedef int64_t (*fn_col_int64)(sqlite3_stmt *, int);
typedef double (*fn_col_double)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_col_text)(sqlite3_stmt *, int);
typedef int (*fn_col_bytes)(sqlite3_stmt *, int);
typedef int (*fn_finalize)(sqlite3_stmt *);

typedef struct {
    HMODULE mod;
    fn_open_v2 open_v2;
    fn_close_v2 close_v2;
    fn_busy_timeout busy_timeout;
    fn_prepare_v2 prepare_v2;
    fn_bind_int64 bind_int64;
    fn_bind_double bind_double;
    fn_step step;
    fn_col_int64 col_int64;
    fn_col_double col_double;
    fn_col_text col_text;
    fn_col_bytes col_bytes;
    fn_finalize finalize;
    bool loaded;
    bool tried;
} SqliteApi;

static SqliteApi g_sql = {0};
static INIT_ONCE g_sql_once = INIT_ONCE_STATIC_INIT;

static BOOL CALLBACK load_winsqlite_once(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    g_sql.tried = true;
    HMODULE m = LoadLibraryW(L"winsqlite3.dll");
    if (!m) return TRUE;
    g_sql.mod          = m;
    g_sql.open_v2      = (fn_open_v2)GetProcAddress(m, "sqlite3_open_v2");
    g_sql.close_v2     = (fn_close_v2)GetProcAddress(m, "sqlite3_close_v2");
    g_sql.busy_timeout = (fn_busy_timeout)GetProcAddress(m, "sqlite3_busy_timeout");
    g_sql.prepare_v2   = (fn_prepare_v2)GetProcAddress(m, "sqlite3_prepare_v2");
    g_sql.bind_int64   = (fn_bind_int64)GetProcAddress(m, "sqlite3_bind_int64");
    g_sql.bind_double  = (fn_bind_double)GetProcAddress(m, "sqlite3_bind_double");
    g_sql.step         = (fn_step)GetProcAddress(m, "sqlite3_step");
    g_sql.col_int64    = (fn_col_int64)GetProcAddress(m, "sqlite3_column_int64");
    g_sql.col_double   = (fn_col_double)GetProcAddress(m, "sqlite3_column_double");
    g_sql.col_text     = (fn_col_text)GetProcAddress(m, "sqlite3_column_text");
    g_sql.col_bytes    = (fn_col_bytes)GetProcAddress(m, "sqlite3_column_bytes");
    g_sql.finalize     = (fn_finalize)GetProcAddress(m, "sqlite3_finalize");

    if (g_sql.open_v2 && g_sql.close_v2 && g_sql.busy_timeout &&
        g_sql.prepare_v2 && g_sql.bind_int64 && g_sql.bind_double &&
        g_sql.step && g_sql.col_int64 && g_sql.col_double &&
        g_sql.col_text && g_sql.col_bytes && g_sql.finalize) {
        g_sql.loaded = true;
    }
    return TRUE;
}

static bool ensure_sqlite(void) {
    InitOnceExecuteOnce(&g_sql_once, load_winsqlite_once, NULL, NULL);
    return g_sql.loaded;
}

static char *build_ro_uri(const uint8_t *path_ptr, size_t path_len) {
    if (!path_ptr || path_len == 0 || path_len > 2048) return NULL;
    for (size_t i = 0; i < path_len; i++) {
        if (path_ptr[i] == 0) return NULL;
    }
    // Percent-encode '?' and '#' and convert '\' to '/' for SQLite file: URI.
    size_t cap = path_len * 3 + 32;
    char *uri = (char *)malloc(cap);
    if (!uri) return NULL;
    size_t pos = 0;
    memcpy(uri + pos, "file:", 5); pos += 5;
    for (size_t i = 0; i < path_len; i++) {
        uint8_t c = path_ptr[i];
        if (c == '\\') {
            uri[pos++] = '/';
        } else if (c == '?') {
            memcpy(uri + pos, "%3F", 3); pos += 3;
        } else if (c == '#') {
            memcpy(uri + pos, "%23", 3); pos += 3;
        } else if (c == '%') {
            memcpy(uri + pos, "%25", 3); pos += 3;
        } else {
            uri[pos++] = (char)c;
        }
    }
    const char *suffix = "?mode=ro";
    memcpy(uri + pos, suffix, strlen(suffix) + 1);
    return uri;
}

static bool is_ident_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '_' || c == '-';
}

// Extract turn.id="..." (or turn.id=...) and "service_tier":"..." after last ` tags_json=`.
static bool extract_turn_and_tier(
    const char *body, size_t body_len,
    const char **out_turn, size_t *out_turn_len,
    const char **out_tier, size_t *out_tier_len
) {
    // 1) turn.id=
    const char *needle = "turn.id=";
    size_t nlen = 8;
    const char *turn = NULL;
    size_t turn_len = 0;
    for (size_t i = 0; i + nlen < body_len; i++) {
        if (memcmp(body + i, needle, nlen) == 0 && (i == 0 || !is_ident_char(body[i - 1]))) {
            size_t j = i + nlen;
            if (j < body_len && body[j] == '"') j++;
            size_t start = j;
            while (j < body_len && is_ident_char(body[j])) j++;
            if (j > start) {
                turn = body + start;
                turn_len = j - start;
                break;
            }
        }
    }
    if (!turn || turn_len == 0) return false;

    // 2) Last occurrence of ` tags_json=`
    const char *tmark = " tags_json=";
    size_t tmlen = 11;
    const char *tags = NULL;
    for (size_t i = body_len; i >= tmlen; i--) {
        if (memcmp(body + (i - tmlen), tmark, tmlen) == 0) {
            tags = body + i;
            break;
        }
        if (i == tmlen) break;
    }
    if (!tags) return false;
    size_t tags_len = (size_t)((body + body_len) - tags);

    // 3) "service_tier" : "<val>"
    const char *sk = "\"service_tier\"";
    size_t sklen = 14;
    const char *found = NULL;
    for (size_t i = 0; i + sklen < tags_len; i++) {
        if (memcmp(tags + i, sk, sklen) == 0) {
            found = tags + i + sklen;
            break;
        }
    }
    if (!found) return false;
    const char *end = tags + tags_len;
    while (found < end && (*found == ' ' || *found == '\t')) found++;
    if (found >= end || *found != ':') return false;
    found++;
    while (found < end && (*found == ' ' || *found == '\t')) found++;
    if (found >= end || *found != '"') return false;
    found++;
    const char *val_start = found;
    while (found < end && *found != '"' && *found != '\r' && *found != '\n' && *found != '\t') found++;
    if (found >= end || *found != '"' || found == val_start) return false;

    *out_turn = turn;
    *out_turn_len = turn_len;
    *out_tier = val_start;
    *out_tier_len = (size_t)(found - val_start);
    return true;
}

int32_t hq_codex_poll_speed_tags(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t after_id,
    uint32_t max_rows,
    uint8_t *out_buf, size_t out_cap,
    uint64_t *out_len,
    uint32_t *out_row_count,
    int64_t *out_max_id
) {
    if (out_len) *out_len = 0;
    if (out_row_count) *out_row_count = 0;
    if (out_max_id) *out_max_id = after_id;
    if (!db_path_ptr || db_path_len == 0 || !out_buf || !out_len || !out_row_count || !out_max_id) {
        return HQ_SQLITE_ERR_BAD_ARG;
    }
    if (!ensure_sqlite()) return HQ_SQLITE_UNAVAILABLE;
    if (max_rows == 0) max_rows = 512u;

    char *uri = build_ro_uri(db_path_ptr, db_path_len);
    if (!uri) return HQ_SQLITE_ERR_BAD_ARG;

    sqlite3 *db = NULL;
    int rc = g_sql.open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL);
    free(uri);
    if (rc != SQLITE_OK_CODE || !db) {
        if (db) g_sql.close_v2(db);
        return HQ_SQLITE_ERR_OPEN;
    }
    g_sql.busy_timeout(db, 1000);

    // Replay one boundary row. A replacement DB can reuse the cursor ID;
    // journal updates for unchanged (thread, turn, speed) are idempotent.
    static const char *SQL =
        "SELECT id, thread_id, feedback_log_body FROM logs "
        "WHERE target = 'feedback_tags' AND id >= ?1 "
        "AND instr(feedback_log_body, ' tags_json=') > 0 "
        "AND instr(feedback_log_body, 'service_tier') > 0 "
        "ORDER BY id ASC LIMIT ?2";

    sqlite3_stmt *stmt = NULL;
    if (g_sql.prepare_v2(db, SQL, -1, &stmt, NULL) != SQLITE_OK_CODE || !stmt) {
        g_sql.close_v2(db);
        return HQ_SQLITE_ERR_QUERY;
    }
    g_sql.bind_int64(stmt, 1, after_id);
    g_sql.bind_int64(stmt, 2, (int64_t)max_rows);

    size_t pos = 0;
    uint32_t scanned = 0;
    int64_t max_id = after_id;
    while ((rc = g_sql.step(stmt)) == SQLITE_ROW_CODE) {
        const int64_t previous = max_id;
        scanned++;
        int64_t row_id = g_sql.col_int64(stmt, 0);
        const char *thread = (const char *)g_sql.col_text(stmt, 1);
        int thread_len = g_sql.col_bytes(stmt, 1);
        const char *body = (const char *)g_sql.col_text(stmt, 2);
        int body_len = g_sql.col_bytes(stmt, 2);

        if (row_id > max_id) max_id = row_id;
        if (!thread || thread_len <= 0 || !body || body_len <= 0) continue;

        const char *turn = NULL;
        size_t turn_len = 0;
        const char *tier = NULL;
        size_t tier_len = 0;
        if (!extract_turn_and_tier(body, (size_t)body_len, &turn, &turn_len, &tier, &tier_len)) {
            continue;
        }

        char id_str[32];
        int id_len = snprintf(id_str, sizeof(id_str), "%lld", (long long)row_id);
        if (id_len <= 0) continue;

        size_t line_len = (size_t)id_len + 1 + (size_t)thread_len + 1 + turn_len + 1 + tier_len + 1;
        if (line_len > out_cap || memchr(thread, '\t', thread_len) ||
            memchr(thread, '\r', thread_len) || memchr(thread, '\n', thread_len)) continue;
        if (line_len > out_cap - pos) {
            max_id = previous;
            scanned = max_rows; // Drain again from this boundary.
            break;
        }

        memcpy(out_buf + pos, id_str, (size_t)id_len); pos += (size_t)id_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, thread, (size_t)thread_len); pos += (size_t)thread_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, turn, turn_len); pos += turn_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, tier, tier_len); pos += tier_len;
        out_buf[pos++] = '\n';
    }

    g_sql.finalize(stmt);
    // An empty incremental SELECT cannot itself report a regressed sequence.
    // Check the actual rowid high-water mark after rotation or replacement.
    if (rc == SQLITE_DONE_CODE && scanned == 0 && after_id > 0) {
        stmt = NULL;
        if (g_sql.prepare_v2(db, "SELECT max(id) FROM logs", -1, &stmt, NULL) == SQLITE_OK_CODE && stmt) {
            if (g_sql.step(stmt) == SQLITE_ROW_CODE) {
                const int64_t last = g_sql.col_int64(stmt, 0);
                if (last < after_id) max_id = last;
            }
            g_sql.finalize(stmt);
        }
    }
    g_sql.close_v2(db);
    if (rc != SQLITE_ROW_CODE && rc != SQLITE_DONE_CODE) return HQ_SQLITE_ERR_QUERY;

    *out_len = (uint64_t)pos;
    *out_row_count = scanned;
    *out_max_id = max_id;
    return HQ_SQLITE_OK;
}

int32_t hq_codex_legacy_speeds(
    const uint8_t *db_path_ptr, size_t db_path_len,
    uint8_t *out_buf, size_t out_cap, uint64_t *out_len
) {
    if (!out_len || !out_buf || !out_cap) return HQ_SQLITE_ERR_BAD_ARG;
    *out_len = 0;
    if (!ensure_sqlite()) return HQ_SQLITE_UNAVAILABLE;
    char *uri = build_ro_uri(db_path_ptr, db_path_len);
    if (!uri) return HQ_SQLITE_ERR_BAD_ARG;
    sqlite3 *db = NULL;
    int rc = g_sql.open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL);
    free(uri);
    if (rc != SQLITE_OK_CODE || !db) {
        if (db) g_sql.close_v2(db);
        return HQ_SQLITE_ERR_OPEN;
    }
    // Do not import usage or totals. Return only unambiguous identities and
    // their observed tier, newest first, bounded even for very large archives.
    static const char *SQL =
        "SELECT source_id,printf('%lld:%s:%lld:%lld:%lld',timestamp_ms/1000,"
        "model,input_tokens,cache_read_tokens,output_tokens),speed "
        "FROM usage_entry WHERE provider='codex' AND speed IN ('Fast','Ultrafast') "
        "AND length(source_id) BETWEEN 7 AND 128 AND length(model) BETWEEN 1 AND 96 "
        "AND timestamp_ms>0 AND input_tokens>=0 AND output_tokens>=0 AND cache_read_tokens>=0 "
        "ORDER BY timestamp_ms DESC LIMIT 32768";
    sqlite3_stmt *stmt = NULL;
    g_sql.busy_timeout(db, 200);
    if (g_sql.prepare_v2(db, SQL, -1, &stmt, NULL) != SQLITE_OK_CODE || !stmt) {
        g_sql.close_v2(db);
        return HQ_SQLITE_ERR_QUERY;
    }
    size_t pos = 0;
    while ((rc = g_sql.step(stmt)) == SQLITE_ROW_CODE) {
        size_t begin = pos;
        for (int col = 0; col < 3; col++) {
            const char *v = (const char *)g_sql.col_text(stmt, col);
            int n = g_sql.col_bytes(stmt, col);
            if (!v || n <= 0 || (size_t)n >= out_cap - pos || memchr(v, 0, n) ||
                memchr(v, '\n', n) || memchr(v, '\r', n) || memchr(v, '\t', n)) {
                pos = begin;
                break;
            }
            memcpy(out_buf + pos, v, (size_t)n);
            pos += (size_t)n;
            out_buf[pos++] = col == 2 ? '\n' : '\t';
        }
        if (out_cap - pos < 512) break;
    }
    g_sql.finalize(stmt);
    g_sql.close_v2(db);
    if (rc != SQLITE_DONE_CODE && rc != SQLITE_ROW_CODE) return HQ_SQLITE_ERR_QUERY;
    *out_len = (uint64_t)pos;
    return HQ_SQLITE_OK;
}

int32_t hq_skydive_read_timestamps(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t since_ms,
    int64_t *out_ts, size_t out_cap,
    uint64_t *out_count
) {
    if (out_count) *out_count = 0;
    if (!db_path_ptr || db_path_len == 0 || !out_ts || !out_count) {
        return HQ_SQLITE_ERR_BAD_ARG;
    }
    if (!ensure_sqlite()) return HQ_SQLITE_UNAVAILABLE;

    char *uri = build_ro_uri(db_path_ptr, db_path_len);
    if (!uri) return HQ_SQLITE_ERR_BAD_ARG;

    sqlite3 *db = NULL;
    int rc = g_sql.open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL);
    free(uri);
    if (rc != SQLITE_OK_CODE || !db) {
        if (db) g_sql.close_v2(db);
        return HQ_SQLITE_ERR_OPEN;
    }
    g_sql.busy_timeout(db, 1000);

    static const char *SQL =
        "SELECT DISTINCT created FROM history_items "
        "WHERE created > 0 AND created >= ?1 ORDER BY created ASC";

    sqlite3_stmt *stmt = NULL;
    if (g_sql.prepare_v2(db, SQL, -1, &stmt, NULL) != SQLITE_OK_CODE || !stmt) {
        g_sql.close_v2(db);
        return HQ_SQLITE_ERR_QUERY;
    }
    double since_sec = (since_ms > 0) ? ((double)since_ms / 1000.0) : 0.0;
    g_sql.bind_double(stmt, 1, since_sec);

    size_t count = 0;
    while (count < out_cap && g_sql.step(stmt) == SQLITE_ROW_CODE) {
        double raw = g_sql.col_double(stmt, 0);
        if (!isfinite(raw) || raw <= 0.0) continue;
        int64_t ms = (raw > 1e12) ? (int64_t)llround(raw) : (int64_t)llround(raw * 1000.0);
        if (ms >= since_ms) {
            out_ts[count++] = ms;
        }
    }

    g_sql.finalize(stmt);
    g_sql.close_v2(db);
    *out_count = (uint64_t)count;
    return HQ_SQLITE_OK;
}
