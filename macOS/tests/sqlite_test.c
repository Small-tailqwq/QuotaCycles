// clang -std=c17 -Wall -Wextra -Werror macOS/tests/sqlite_test.c ffi/macos_sqlite.c -lsqlite3 -o /tmp/hq-sqlite-test
#include "../../ffi/winsqlite_ro.h"

#include <limits.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
    fprintf(stderr, "SQLite test failed at line %d: %s\n", __LINE__, #expr); \
    exit(1); \
} } while (0)

static void sql(sqlite3 *db, const char *query) {
    CHECK(sqlite3_exec(db, query, NULL, NULL, NULL) == SQLITE_OK);
}

static void path_join(char *out, const char *stem, const char *suffix) {
    int n = snprintf(out, PATH_MAX, "%s%s", stem, suffix);
    CHECK(n > 0 && n < PATH_MAX);
}

struct snapshot {
    struct stat st;
    void *bytes;
};

static struct snapshot snapshot(const char *file) {
    struct snapshot s;
    CHECK(stat(file, &s.st) == 0);
    CHECK(s.st.st_size > 0);
    FILE *f = fopen(file, "rb");
    CHECK(f);
    s.bytes = malloc((size_t)s.st.st_size);
    CHECK(s.bytes && fread(s.bytes, (size_t)s.st.st_size, 1, f) == 1);
    CHECK(fclose(f) == 0);
    return s;
}

static void check_unchanged(struct snapshot before, const char *file) {
    struct snapshot after = snapshot(file);
    CHECK(before.st.st_size == after.st.st_size);
    CHECK(before.st.st_mtimespec.tv_sec == after.st.st_mtimespec.tv_sec);
    CHECK(before.st.st_mtimespec.tv_nsec == after.st.st_mtimespec.tv_nsec);
    CHECK(memcmp(before.bytes, after.bytes, (size_t)before.st.st_size) == 0);
    free(before.bytes);
    free(after.bytes);
}

static const char schema[] =
    "CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,feedback_log_body TEXT);"
    "CREATE TABLE history_items(created);"
    "CREATE TABLE usage_entry(source_id,model,timestamp_ms,input_tokens,cache_read_tokens,output_tokens,provider,speed);"
    "INSERT INTO usage_entry VALUES"
    "('codex:test','model',2000,1,2,3,'codex','Fast'),"
    "('codex:test','model',1000,2,3,4,'codex','Ultrafast'),"
    "('codex:test','model',1000,2,3,4,'codex','Standard'),"
    "('codex:test','model',1000,2,3,4,'other','Fast'),"
    "('codex:bad','bad\tmodel',1000,2,3,4,'codex','Fast');";
static const char sample[] =
    "INSERT INTO logs VALUES"
    "(1,'th1','other','turn.id=nope tags_json={\"service_tier\":\"default\"}'),"
    "(2,'th1','feedback_tags','turn.id=\"turn-a\" tags_json={\"service_tier\":\"priority\"}'),"
    "(3,'th1','feedback_tags','noturn.id=bad tags_json={\"service_tier\":\"default\"}'),"
    "(4,'th2','feedback_tags','turn.id=turn_b tags_json={\"service_tier\":\"old\"} tags_json={\"service_tier\" : \"ultrafast\"}'),"
    "(5,'th\tx','feedback_tags','turn.id=x tags_json={\"service_tier\":\"default\"}'),"
    "(6,'th3','feedback_tags','turn.id=x tags_json={\"service_tier\":\"broken\ntier\"}'),"
    "(7,'th3','feedback_tags','turn.id=x tags_json={}'),"
    "(8,NULL,'feedback_tags',NULL),"
    "(9,'th3','feedback_tags','tags_json={\"service_tier\":\"lost\"}');"
    "INSERT INTO history_items VALUES"
    "(1797800001.5556),(1797800000.0004),(1797800000.00049),"
    "(1797800001556),(1797800001000),(1797800000.5),(1797800001),"
    "(1797799999.999),(0),(-1),(1e999),(NULL),('bad');";

static uint8_t buf[262144];
static uint64_t len;
static uint32_t rows;
static int64_t cursor;

static void poll(const char *path, int64_t after, uint32_t limit, size_t cap) {
    memset(buf, 0xee, sizeof(buf));
    CHECK(hq_codex_poll_speed_tags((const uint8_t *)path, strlen(path), after,
          limit, buf, cap, &len, &rows, &cursor) == HQ_SQLITE_OK);
    CHECK(len <= cap && len < sizeof(buf) && buf[len] == 0xee);
}

static void check_tags(const char *path) {
    static const char first[] = "2\tth1\tturn-a\tpriority\n";
    static const char second[] = "4\tth2\tturn_b\tultrafast\n";
    poll(path, 0, 0, sizeof(buf));
    CHECK(rows == 2 && cursor == 9 && len == sizeof(first) + sizeof(second) - 2);
    CHECK(!memcmp(buf, first, sizeof(first) - 1));
    CHECK(!memcmp(buf + sizeof(first) - 1, second, sizeof(second) - 1));
    poll(path, cursor, 10, sizeof(buf));
    CHECK(!len && !rows && cursor == 9);
    poll(path, 0, 1, sizeof(buf));
    CHECK(rows == 1 && cursor == 2 && len == sizeof(first) - 1);
    poll(path, 0, 10, sizeof(first) - 2);
    CHECK(rows == 10 && !len && cursor < 2);
    poll(path, cursor, 10, sizeof(first) - 1);
    CHECK(rows == 10 && cursor >= 2 && cursor < 4 && len == sizeof(first) - 1);
    poll(path, cursor, 10, sizeof(buf));
    CHECK(rows == 1 && cursor == 9 && len == sizeof(second) - 1);
    CHECK(!memcmp(buf, second, len));
    poll(path, 200, 10, sizeof(buf));
    CHECK(rows == 0 && cursor == 9); // A rotated database.
}

static void check_skydive(const char *path) {
    int64_t base = 1797800000000;
    int64_t times[8] = {0};
    uint64_t count = 0;
    const uint8_t *p = (const uint8_t *)path;
    CHECK(hq_skydive_read_timestamps(p, strlen(path), base, times, 8, &count) == HQ_SQLITE_OK);
    CHECK(count == 4 && times[0] == base && times[1] == base + 500);
    CHECK(times[2] == base + 1000 && times[3] == base + 1556);
    CHECK(hq_skydive_read_timestamps(p, strlen(path), base + 501, times, 1, &count) == HQ_SQLITE_OK);
    CHECK(count == 1 && times[0] == base + 1000 && times[1] == base + 500);
    CHECK(hq_skydive_read_timestamps(p, strlen(path), base, times, 0, &count) == HQ_SQLITE_OK);
    CHECK(!count);
}

static void check_errors(const char *path) {
    const uint8_t *p = (const uint8_t *)path;
    CHECK(hq_codex_poll_speed_tags(p, strlen(path), 7, 1, buf, sizeof(buf), &len,
                                  &rows, &cursor) == HQ_SQLITE_ERR_OPEN);
    CHECK(cursor == 7 && !len && !rows && access(path, F_OK) != 0);
    CHECK(hq_codex_poll_speed_tags(p, strlen(path) + 1, 0, 1, buf, 1, &len,
                                  &rows, &cursor) == HQ_SQLITE_ERR_BAD_ARG);
    CHECK(hq_codex_poll_speed_tags(NULL, 1, 0, 1, buf, 1, &len,
                                  &rows, &cursor) == HQ_SQLITE_ERR_BAD_ARG);
    CHECK(hq_codex_poll_speed_tags(p, strlen(path), 0, 1, NULL, 1, &len,
                                  &rows, &cursor) == HQ_SQLITE_ERR_BAD_ARG);
    CHECK(hq_skydive_read_timestamps(p, strlen(path), 0, NULL, 1, &len) == HQ_SQLITE_ERR_BAD_ARG);
    sqlite3 *db = NULL;
    CHECK(sqlite3_open(path, &db) == SQLITE_OK);
    sql(db, "CREATE TABLE unrelated(x);");
    CHECK(sqlite3_close(db) == SQLITE_OK);
    CHECK(hq_codex_poll_speed_tags(p, strlen(path), 1, 1, buf, 1, &len,
                                  &rows, &cursor) == HQ_SQLITE_ERR_QUERY);
    CHECK(cursor == 1 && !len && !rows);
    CHECK(hq_skydive_read_timestamps(p, strlen(path), 0, &cursor, 1, &len) == HQ_SQLITE_ERR_QUERY);
    CHECK(!len);
}

int main(void) {
    char dir[PATH_MAX], path[PATH_MAX], wal[PATH_MAX], shm[PATH_MAX];
    const char *tmp = getenv("TMPDIR");
    path_join(dir, tmp && *tmp ? tmp : "/tmp", "/hq-sqlite-XXXXXX");
    CHECK(mkdtemp(dir));
    path_join(path, dir, "/#日志? quota %.sqlite");
    path_join(wal, path, "-wal");
    path_join(shm, path, "-shm");
    check_errors(path);
    sqlite3 *db = NULL;
    CHECK(sqlite3_open(path, &db) == SQLITE_OK);
    sql(db, "PRAGMA journal_mode=DELETE;");
    sql(db, schema);
    sql(db, sample);
    CHECK(sqlite3_close(db) == SQLITE_OK);
    CHECK(chmod(path, 0400) == 0 && chmod(dir, 0500) == 0);
    struct snapshot main_file = snapshot(path);
    check_tags(path);
    const char expected[] = "codex:test\t2:model:1:2:3\tFast\ncodex:test\t1:model:2:3:4\tUltrafast\n";
    CHECK(hq_codex_legacy_speeds((const uint8_t *)path, strlen(path), buf, sizeof(buf), &len) == HQ_SQLITE_OK);
    CHECK(len == sizeof(expected) - 1 && !memcmp(buf, expected, len));
    CHECK(hq_codex_legacy_speeds((const uint8_t *)path, strlen(path), buf, 7, &len) == HQ_SQLITE_OK && len == 0);
    check_skydive(path);
    check_unchanged(main_file, path);
    CHECK(access(wal, F_OK) != 0 && access(shm, F_OK) != 0);

    // A live writer leaves committed data in the WAL. The reader must see
    // those rows while leaving both the main file and WAL byte-for-byte intact.
    CHECK(chmod(dir, 0700) == 0 && chmod(path, 0600) == 0);
    CHECK(sqlite3_open(path, &db) == SQLITE_OK);
    sql(db, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    sql(db, "DELETE FROM logs;"
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2051)"
            " INSERT INTO logs SELECT i+2147483648,'th','feedback_tags',"
            " 'turn.id=t-'||i||' tags_json={\"service_tier\":\"default\"}' FROM n;");
    main_file = snapshot(path);
    struct snapshot journal = snapshot(wal);
    poll(path, 0, 2048, sizeof(buf));
    CHECK(rows == 2048 && cursor == 2147483648LL + 2048);
    poll(path, cursor, 2048, sizeof(buf));
    CHECK(rows == 4 && cursor == 2147483648LL + 2051); // Replay one boundary row.
    poll(path, cursor, 2048, sizeof(buf));
    CHECK(rows == 1 && cursor == 2147483648LL + 2051);
    check_skydive(path);
    check_unchanged(main_file, path);
    check_unchanged(journal, wal);
    CHECK(sqlite3_close(db) == SQLITE_OK);
    if (access(wal, F_OK) == 0) CHECK(unlink(wal) == 0);
    if (access(shm, F_OK) == 0) CHECK(unlink(shm) == 0);
    CHECK(unlink(path) == 0 && rmdir(dir) == 0);
    puts("SQLite bridge tests passed");
    return 0;
}
