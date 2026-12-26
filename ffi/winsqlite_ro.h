#ifndef HQ_WINSQLITE_RO_H
#define HQ_WINSQLITE_RO_H

#include <stddef.h>
#include <stdint.h>

enum {
    HQ_SQLITE_OK          = 0,
    HQ_SQLITE_UNAVAILABLE = 1,
    HQ_SQLITE_ERR_OPEN    = -1,
    HQ_SQLITE_ERR_QUERY   = -2,
    HQ_SQLITE_ERR_BAD_ARG = -3,
};

// Dynamically loads Windows system `winsqlite3.dll` (0 bytes binary overhead).
// Opens `db_path` strictly read-only with busy_timeout=1000.
// Reads Codex `logs` table (`target = 'feedback_tags'` and `id >= after_id`) and extracts
// `(id, thread_id, turn_id, service_tier)` rows as UTF-8 TSV lines ("id\tthread\tturn\ttier\n").
// Advances through malformed rows, but never past a valid row that did not fit.
int32_t hq_codex_poll_speed_tags(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t after_id,
    uint32_t max_rows,
    uint8_t *out_buf, size_t out_cap,
    uint64_t *out_len,
    uint32_t *out_row_count,
    int64_t *out_max_id
);

// Optional QuotaCycles migration. Read only accelerated Codex usage fingerprints.
int32_t hq_codex_legacy_speeds(
    const uint8_t *db_path_ptr, size_t db_path_len,
    uint8_t *out_buf, size_t out_cap, uint64_t *out_len
);

// Opens Skydive `primary.sqlite3` strictly read-only and returns DISTINCT `created`
// timestamps >= since_ms (converted from unix seconds to epoch milliseconds).
int32_t hq_skydive_read_timestamps(
    const uint8_t *db_path_ptr, size_t db_path_len,
    int64_t since_ms,
    int64_t *out_ts, size_t out_cap,
    uint64_t *out_count
);

#endif // HQ_WINSQLITE_RO_H
