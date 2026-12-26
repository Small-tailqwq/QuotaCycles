#ifndef HQ_LEGACY_SPEEDS_H
#define HQ_LEGACY_SPEEDS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Do not import usage or totals. Return only unambiguous identities and
// their observed tier, newest first, bounded even for very large archives.
static const char HQ_LEGACY_SPEEDS_SQL[] =
    "SELECT source_id,printf('%lld:%s:%lld:%lld:%lld',timestamp_ms/1000,"
    "model,input_tokens,cache_read_tokens,output_tokens),speed "
    "FROM usage_entry WHERE provider='codex' AND speed IN ('Fast','Ultrafast') "
    "AND length(source_id) BETWEEN 7 AND 128 AND length(model) BETWEEN 1 AND 96 "
    "AND timestamp_ms>0 AND input_tokens>=0 AND output_tokens>=0 AND cache_read_tokens>=0 "
    "ORDER BY timestamp_ms DESC LIMIT 32768";

static inline bool append_speed_field(uint8_t *out, size_t cap, size_t *pos,
                                      const char *value, int n, bool last) {
    if (!value || n <= 0 || (size_t)n >= cap - *pos || memchr(value, 0, n) ||
        memchr(value, '\n', n) || memchr(value, '\r', n) || memchr(value, '\t', n))
        return false;
    memcpy(out + *pos, value, (size_t)n);
    *pos += (size_t)n;
    out[(*pos)++] = last ? '\n' : '\t';
    return true;
}

#endif
