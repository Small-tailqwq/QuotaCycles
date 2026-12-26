// Native implementation of the SQLite ABI used by src/ffi/winsqlite.blood.
// Link with macOS libsqlite3. Only the extracted tags and timestamps cross the ABI.
#include "winsqlite_ro.h"

#include <inttypes.h>
#include <limits.h>
#include <sqlite3.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static int32_t open_readonly(const uint8_t *path, size_t len, sqlite3 **out) {
    char file[PATH_MAX], absolute[PATH_MAX];
    struct stat st;
    if (!path || !len || len >= sizeof(file) || memchr(path, 0, len))
        return HQ_SQLITE_ERR_BAD_ARG;
    memcpy(file, path, len);
    file[len] = 0;
    // A plain absolute path avoids SQLite's file: URI parsing and preserves
    // literal '#', '%', '?' and backslash characters in macOS filenames.
    if (!realpath(file, absolute) || stat(absolute, &st) || !S_ISREG(st.st_mode))
        return HQ_SQLITE_ERR_OPEN;

    sqlite3 *db = NULL;
    int flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW;
    if (sqlite3_open_v2(absolute, &db, flags, NULL) != SQLITE_OK ||
        sqlite3_db_readonly(db, "main") != 1) {
        sqlite3_close(db);
        return HQ_SQLITE_ERR_OPEN;
    }
    // Keep ordinary SQLite locking and WAL visibility for live clients.
    sqlite3_busy_timeout(db, 1000);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, NULL);
    if (sqlite3_exec(db, "PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;",
                     NULL, NULL, NULL) != SQLITE_OK) {
        sqlite3_close(db);
        return HQ_SQLITE_ERR_QUERY;
    }
    *out = db;
    return HQ_SQLITE_OK;
}

static bool prepare(sqlite3 *db, const char *sql, sqlite3_stmt **stmt) {
    return sqlite3_prepare_v3(db, sql, -1, SQLITE_PREPARE_NO_VTAB, stmt, NULL) == SQLITE_OK &&
           sqlite3_stmt_readonly(*stmt);
}

static bool id_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '_' || c == '-';
}

struct tag {
    const char *turn;
    const char *tier;
    size_t turn_len;
    size_t tier_len;
};

// Match quoted or bare turn.id and the service tier in the *last* tags_json.
// Only identifier characters can enter the TSV, even with malformed log data.
static bool parse_tag(const char *body, struct tag *tag) {
    const char *p = body;
    while ((p = strstr(p, "turn.id=")) && p > body && id_char(p[-1]))
        p += 8;
    if (!p) return false;
    p += 8;
    bool quoted = *p == '"';
    if (quoted) ++p;
    tag->turn = p;
    while (id_char(*p)) ++p;
    tag->turn_len = (size_t)(p - tag->turn);
    if (!tag->turn_len || (quoted && *p != '"')) return false;

    static const char marker[] = " tags_json=";
    const char *last = NULL;
    while ((p = strstr(p, marker))) {
        p += sizeof(marker) - 1;
        last = p;
    }
    static const char key[] = "\"service_tier\"";
    if (!last || !(p = strstr(last, key))) return false;
    p += sizeof(key) - 1;
    p += strspn(p, " \t");
    if (*p++ != ':') return false;
    p += strspn(p, " \t");
    if (*p++ != '"') return false;
    tag->tier = p;
    while (id_char(*p)) ++p;
    tag->tier_len = (size_t)(p - tag->tier);
    return tag->tier_len > 0 && *p == '"';
}

int32_t hq_codex_poll_speed_tags(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t after_id, uint32_t max_rows,
    uint8_t *out_buf, size_t out_cap,
    uint64_t *out_len, uint32_t *out_row_count, int64_t *out_max_id
) {
    if (out_len) *out_len = 0;
    if (out_row_count) *out_row_count = 0;
    if (out_max_id) *out_max_id = after_id;
    if (!out_buf || !out_len || !out_row_count || !out_max_id)
        return HQ_SQLITE_ERR_BAD_ARG;

    sqlite3 *db = NULL;
    int32_t status = open_readonly(db_path_ptr, db_path_len, &db);
    if (status != HQ_SQLITE_OK) return status;
    status = HQ_SQLITE_ERR_QUERY;
    sqlite3_stmt *stmt = NULL;
    // Replay the cursor too: after rotation a new row can reuse the last ID.
    // The Blood speed journal deduplicates the repeated boundary record.
    // A smaller max id tells the Blood journal to restart after DB rotation.
    if (!prepare(db, "SELECT max(id) FROM logs", &stmt) ||
        sqlite3_step(stmt) != SQLITE_ROW)
        goto done;
    int64_t end_id = sqlite3_column_int64(stmt, 0);
    sqlite3_finalize(stmt);
    stmt = NULL;
    static const char query[] =
        "SELECT id, thread_id, feedback_log_body FROM logs "
        "WHERE target = 'feedback_tags' AND id >= ?1 AND id <= ?2 "
        "AND instr(feedback_log_body, ' tags_json=') > 0 "
        "AND instr(feedback_log_body, 'service_tier') > 0 "
        "ORDER BY id ASC";
    if (!prepare(db, query, &stmt) ||
        sqlite3_bind_int64(stmt, 1, after_id) != SQLITE_OK ||
        sqlite3_bind_int64(stmt, 2, end_id) != SQLITE_OK)
        goto done;

    size_t pos = 0;
    uint32_t count = 0;
    bool more = false;
    int64_t cursor = after_id;
    if (!max_rows) max_rows = 512;
    while (count < max_rows) {
        int rc = sqlite3_step(stmt);
        if (rc == SQLITE_DONE) {
            cursor = end_id;
            break;
        }
        if (rc != SQLITE_ROW) goto done;
        int64_t row_id = sqlite3_column_int64(stmt, 0);
        const char *thread = (const char *)sqlite3_column_text(stmt, 1);
        const char *body = (const char *)sqlite3_column_text(stmt, 2);
        size_t thread_len = (size_t)sqlite3_column_bytes(stmt, 1);
        size_t body_len = (size_t)sqlite3_column_bytes(stmt, 2);
        struct tag tag;
        if (!thread || !thread_len || !body || memchr(body, 0, body_len) ||
            strspn(thread, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != thread_len ||
            !parse_tag(body, &tag)) {
            cursor = row_id;
            continue;
        }

        char id[32];
        int id_len = snprintf(id, sizeof(id), "%" PRId64, row_id);
        if (id_len <= 0 || (size_t)id_len >= sizeof(id)) goto done;
        size_t needed = (size_t)id_len + thread_len + tag.turn_len + tag.tier_len + 4;
        // Never consume a row we could not deliver. The next call can retry
        // with an empty (or larger) output buffer and the same cursor.
        if (needed > out_cap - pos) {
            more = true;
            break;
        }
        memcpy(out_buf + pos, id, (size_t)id_len);
        pos += (size_t)id_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, thread, thread_len);
        pos += thread_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, tag.turn, tag.turn_len);
        pos += tag.turn_len;
        out_buf[pos++] = '\t';
        memcpy(out_buf + pos, tag.tier, tag.tier_len);
        pos += tag.tier_len;
        out_buf[pos++] = '\n';
        cursor = row_id;
        ++count;
    }
    *out_len = pos;
    *out_row_count = more ? max_rows : count;
    *out_max_id = cursor;
    status = HQ_SQLITE_OK;
done:
    sqlite3_finalize(stmt);
    sqlite3_close(db);
    return status;
}

// Match the existing Windows migration ABI. The caller joins each fingerprint
// to one local usage row. No stored account, cost or balance is imported.
int32_t hq_codex_legacy_speeds(
    const uint8_t *path, size_t length, uint8_t *out, size_t capacity, uint64_t *out_len
) {
    if (out_len) *out_len = 0;
    if (!out || !out_len || !capacity) return HQ_SQLITE_ERR_BAD_ARG;
    sqlite3 *db = NULL;
    int32_t status = open_readonly(path, length, &db);
    if (status != HQ_SQLITE_OK) return status;
    sqlite3_busy_timeout(db, 200);
    sqlite3_stmt *stmt = NULL;
    static const char query[] =
        "SELECT source_id,printf('%lld:%s:%lld:%lld:%lld',timestamp_ms/1000,"
        "model,input_tokens,cache_read_tokens,output_tokens),speed "
        "FROM usage_entry WHERE provider='codex' AND speed IN ('Fast','Ultrafast') "
        "AND length(source_id) BETWEEN 7 AND 128 AND length(model) BETWEEN 1 AND 96 "
        "AND timestamp_ms>0 AND input_tokens>=0 AND output_tokens>=0 AND cache_read_tokens>=0 "
        "ORDER BY timestamp_ms DESC LIMIT 32768";
    status = HQ_SQLITE_ERR_QUERY;
    if (!prepare(db, query, &stmt)) goto done;
    size_t pos = 0;
    for (;;) {
        int rc = sqlite3_step(stmt);
        if (rc == SQLITE_DONE) break;
        if (rc != SQLITE_ROW) goto done;
        const unsigned char *parts[3];
        size_t sizes[3];
        size_t width = 3;
        bool valid = true;
        for (int i = 0; i < 3; ++i) {
            parts[i] = sqlite3_column_text(stmt, i);
            sizes[i] = (size_t)sqlite3_column_bytes(stmt, i);
            if (!parts[i] || !sizes[i] || sizes[i] > 512 ||
                strcspn((const char *)parts[i], "\t\r\n") != sizes[i]) {
                valid = false;
                break;
            }
            width += sizes[i];
        }
        if (!valid) continue;
        if (width > capacity - pos) break;
        for (int i = 0; i < 3; ++i) {
            memcpy(out + pos, parts[i], sizes[i]);
            pos += sizes[i];
            out[pos++] = i == 2 ? '\n' : '\t';
        }
    }
    *out_len = pos;
    status = HQ_SQLITE_OK;
done:
    sqlite3_finalize(stmt);
    sqlite3_close(db);
    return status;
}

int32_t hq_skydive_read_timestamps(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t since_ms, int64_t *out_ts, size_t out_cap, uint64_t *out_count
) {
    if (out_count) *out_count = 0;
    if (!out_ts || !out_count) return HQ_SQLITE_ERR_BAD_ARG;
    sqlite3 *db = NULL;
    int32_t status = open_readonly(db_path_ptr, db_path_len, &db);
    if (status != HQ_SQLITE_OK) return status;
    status = HQ_SQLITE_ERR_QUERY;
    sqlite3_stmt *stmt = NULL;
    // Deduplicate *after* normalizing, including databases mixing fractional
    // Unix seconds and epoch milliseconds. Ignore non-numeric and infinite data.
    static const char query[] =
        "SELECT DISTINCT ms FROM ("
        " SELECT CAST(round(CASE WHEN created >= 1e12 THEN created ELSE created * 1000.0 END)"
        " AS INTEGER) AS ms FROM history_items"
        " WHERE created > 0 AND created < 9223372036854775808.0"
        " AND typeof(created) IN ('real','integer')"
        ") WHERE ms >= ?1 ORDER BY ms ASC LIMIT ?2";
    if (!prepare(db, query, &stmt) ||
        sqlite3_bind_int64(stmt, 1, since_ms) != SQLITE_OK ||
        sqlite3_bind_int64(stmt, 2, out_cap > INT64_MAX ? INT64_MAX : (int64_t)out_cap) != SQLITE_OK)
        goto done;
    size_t count = 0;
    int rc;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW && count < out_cap)
        out_ts[count++] = sqlite3_column_int64(stmt, 0);
    if (rc == SQLITE_DONE) {
        *out_count = count;
        status = HQ_SQLITE_OK;
    }
done:
    sqlite3_finalize(stmt);
    sqlite3_close(db);
    return status;
}
