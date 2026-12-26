#!/usr/bin/env python3
"""Offline smoke test. Run with Python 3.9+ and the path to the desktop executable."""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


SESSION = "11111111-2222-3333-4444-555555555555"
ARCHIVED = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
ACCOUNT = "offline-fixture-account"
EMAIL = "fixture@example.invalid"
PRIVATE = "raw-log-body-should-never-be-cached"


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data if isinstance(data, bytes) else json.dumps(data).encode())
    return path


def lines(*events):
    return b"".join(json.dumps(e).encode() + b"\n" for e in events)


def zstd_frame(data):
    """One legal raw-block Zstandard frame, without a compressor dependency."""
    assert 0 < len(data) <= 128 * 1024
    header = b"\x28\xb5\x2f\xfd\xa0" + len(data).to_bytes(4, "little")
    return header + ((len(data) << 3) | 1).to_bytes(3, "little") + data


def stamp(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def metadata(sid, timestamp, model):
    return {"type": "session_meta", "timestamp": stamp(timestamp), "payload": {
        "id": sid, "timestamp": stamp(timestamp), "creator_account_id": ACCOUNT,
        "account_scoped": True, "model_provider": "openai", "model": model,
    }}


def usage(sid, timestamp, turn, tokens, total=None, tier=None):
    payload = {
        "thread_id": sid, "turn_id": turn, "response_id": "response-" + turn,
        "usage": tokens, "thread_token_usage": total or tokens, "turn_token_usage": tokens,
    }
    if tier:
        payload["service_tier"] = tier
    return {"type": "token_usage_record", "timestamp": stamp(timestamp), "payload": payload}


def claude(request, timestamp, output):
    return {"timestamp": stamp(timestamp), "type": "assistant", "message": {
        "id": request, "model": "claude-opus-4-6", "content": PRIVATE, "usage": {
            "input_tokens": 100_000, "output_tokens": output,
            "cache_creation_input_tokens": 80_000, "cache_read_input_tokens": 1_000_000,
        },
    }}


def fixtures(home, now):
    codex = home / ".codex"
    tokens = {"input_tokens": 1_000_000, "cached_input_tokens": 500_000,
              "output_tokens": 200_000, "reasoning_output_tokens": 100_000}
    limits = {"type": "event_msg", "timestamp": stamp(now - 600), "payload": {
        "type": "token_count", "rate_limits": {
            "limit_id": "codex", "plan_type": "pro100",
            "primary": {"window_minutes": 300, "used_percent": 18, "resets_at": now + 7200},
            "secondary": {"window_minutes": 10080.0, "used_percent": 40,
                          "resets_at": float(now + 172800)},
        },
    }}
    session = write(codex / "sessions" / "2026/12/25" / ("rollout-" + SESSION + ".jsonl"),
                    lines(metadata(SESSION, now - 3600, "gpt-6.3-astra"),
                          usage(SESSION, now - 1800, "turn-1", tokens), limits))
    archived = lines(metadata(ARCHIVED, now - 24000, "gpt-6.2-sol"),
                     usage(ARCHIVED, now - 21600, "archive", {"output_tokens": 100_000},
                           tier="standard"))
    archive = write(codex / "archived_sessions" / (ARCHIVED + ".jsonl.zst"),
                    zstd_frame(archived.rstrip(b"\n")))
    # A duplicate archived copy of the active session must lose to plain JSONL.
    write(codex / "session-cleanup-archive" / (SESSION + ".jsonl.zst"), zstd_frame(archived))

    speed_db = codex / "logs_2.sqlite"
    with closing(sqlite3.connect(speed_db)) as db:
        db.execute("CREATE TABLE logs(id INTEGER PRIMARY KEY, thread_id, target, feedback_log_body)")
        db.execute("INSERT INTO logs VALUES(1, ?, 'feedback_tags', ?)",
                   (SESSION, PRIVATE + ' turn.id="turn-1" tags_json={"service_tier":"priority"}'))
        db.commit()
    sky_db = codex / "skydive/tasks/a/b/primary.sqlite3"
    sky_db.parent.mkdir(parents=True)
    with closing(sqlite3.connect(sky_db)) as db:
        db.execute("CREATE TABLE history_items(created REAL)")
        db.executemany("INSERT INTO history_items VALUES(?)", [(now - 400,), (now - 350,)])
        db.commit()

    project = write(home / ".claude/projects/test project/session.jsonl",
                    lines(claude("old", now - 21600, 20_000),
                          claude("recent", now - 1000, 20_000),
                          claude("recent", now - 900, 1)))
    bridge = write(home / "Library/Application Support/WhereMyTokens/live-session.json", {
        "schemaVersion": 1, "planName": "Pro", "capturedAt": (now - 15) * 1000,
        "rateLimits": {"fiveHour": {"usedPct": 25, "resetsAtMs": (now + 7200) * 1000},
                       "sevenDay": {"usedPct": 50, "resetsAtMs": (now + 172800) * 1000}},
    })

    # A cached Antigravity account without a daemon descriptor keeps all checks offline.
    ag = home / ".gemini/antigravity/plugin_data/agy-powertools"
    reset = (now + 172800) * 1000
    bucket = {"bucketId": "gemini-weekly", "window": "weekly",
              "remainingFraction": 0.5, "resetTimeMs": reset}
    write(ag / "quota-snapshots.json", {EMAIL: {
        "observedAt": now * 1000, "groups": [{"displayName": "Gemini Models", "buckets": [bucket]}],
    }})
    write(ag / "quota-samples.json", [{
        "id": EMAIL + "::gemini-weekly", "active": True, "cycleSummary": {
            "poolKey": "gemini", "window": "weekly", "resetTimeMs": reset,
            "observedUsd": 280, "estimate100Usd": 560, "quality": {"usd": "ok"},
        },
    }])
    update = usage(SESSION, now - 300, "turn-2", {"output_tokens": 100_000},
                   dict(tokens, output_tokens=300_000), tier="standard")
    return session, archive, speed_db, sky_db, project, bridge, update


def check(binary, root):
    home = root / "Offline 测试"
    home.mkdir()
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "HEMOQUOTA_NO_KEYCHAIN": "1"}
    support = home / "Library/Application Support"
    if os.name == "nt":
        env.update(USERPROFILE=str(home), APPDATA=str(support), SYSTEMROOT=os.environ["SYSTEMROOT"])
    app = support / "HemoQuota"
    ledger = app / "ledger.bin"

    def run(*args):
        p = subprocess.run([binary, *args], env=env, cwd=root, capture_output=True,
                           encoding="utf-8", timeout=30)
        assert p.returncode == 0, (p.returncode, p.stdout, p.stderr)
        for marker in (ACCOUNT, EMAIL, PRIVATE):
            assert marker not in p.stdout + p.stderr
        return p.stdout.strip()

    session, archive, speed_db, sky_db, project, bridge, update = fixtures(home, int(time.time()))
    originals = {p: p.read_bytes() for p in (speed_db, sky_db, archive)}
    assert run("--version") == "HemoQuota 2.1.0"
    help_text = run("--help")
    assert "--demo" in help_text and "--view" in help_text
    assert run("--demo", "--dump-live-summary") == help_text
    assert run("--headless-render") == help_text
    assert not app.exists()
    bench = run("--bench-scan", home / ".codex")
    size = session.stat().st_size + archive.stat().st_size
    for field in ("files=2", f"cold_bytes={size}", "cold_events=2", "warm_cached=2", "warm_bytes=0"):
        assert field in bench.split(), bench
    assert not ledger.exists()

    def summary(cached, used, models, short, week):
        text = run("--dump-live-summary")
        for field in (f"codex files=2 cached={cached} ", "plan=pro100 7d_pct=40 ",
                      f"7d_used_c={used} ", "7d_fast_tok=1200000 ", f"7d_models={models} ",
                      f"local_files=1 5h_tok={short} ", f"7d_tok={week} ",
                      "status=account-cache", "acct=fi***@example.invalid groups=1 ",
                      "g7_usd=280/560"):
            assert field in text, (field, text)
        data = ledger.read_bytes()
        if os.name != "nt":
            assert app.stat().st_mode & 0o077 == 0
            assert ledger.stat().st_mode & 0o077 == 0
        assert data.startswith(b"HQL1\x05")
        # std.path.join keeps the home prefix and uses "/" for appended components.
        sky_key = str(home) + "/" + sky_db.relative_to(home).as_posix()
        assert hashlib.sha256(sky_key.encode()).hexdigest()[:16].encode() in data
        for marker in (ACCOUNT, EMAIL, PRIVATE):
            assert marker.encode() not in data
        assert not (root / "HemoQuota").exists()
        return text

    # 305 credits doubled by the SQLite tier, plus 25 from the Zstandard archive.
    first = summary(0, 635, 2, 1_200_000, 2_400_000)
    assert "src=QuotaSourceKind.LocalBridge" in first, first
    assert "claude5h full_cents=800 left_cents=600 eta_ms=reset" in first, first
    assert "claude7d full_cents=800 left_cents=400 eta_ms=reset" in first, first
    write(app / "config.json", {"lang": "En"})
    warm = summary(2, 635, 2, 1_200_000, 2_400_000)
    assert "claude_status=Local Bridge" in warm, warm

    # Split a write across refreshes, replay it once, and finish a streamed
    # Claude response. Each provider should bill only its real delta.
    row = lines(update)
    with session.open("ab") as f:
        f.write(row[:80])
    summary(1, 635, 2, 1_200_000, 2_400_000)
    with session.open("ab") as f:
        f.write(row[80:])
    with project.open("ab") as f:
        f.write(lines(claude("recent", int(time.time()) - 800, 60_000)))
    changed = summary(1, 735, 3, 1_240_000, 2_440_000)
    assert "claude5h full_cents=1200 left_cents=900" in changed, changed
    assert "claude7d full_cents=1000 left_cents=500" in changed, changed
    with session.open("ab") as f:
        f.write(row)
    summary(1, 735, 3, 1_240_000, 2_440_000)
    bridge.unlink()
    local = summary(2, 735, 3, 1_240_000, 2_440_000)
    assert "src=QuotaSourceKind.LocalLog" in local, local
    assert "claude5h full_cents=none left_cents=none" in local, local
    # A rewritten prefix forces a rebase. Keep the usage despite the prior
    # checkpoint's saved response IDs, both plain and after archive rotation.
    session.write_bytes(b"\n" + session.read_bytes())
    summary(1, 735, 3, 1_240_000, 2_440_000)
    write(session.with_suffix(".jsonl.zst"), zstd_frame(session.read_bytes()))
    session.unlink()
    summary(1, 735, 3, 1_240_000, 2_440_000)
    ledger.write_bytes(b"invalid ledger")
    summary(0, 735, 3, 1_240_000, 2_440_000)
    write(app / "config.json", {"lang": "En", "codex_enabled": False,
                                "claude_enabled": False, "antigravity_enabled": False})
    disabled = run("--dump-live-summary")
    assert "codex files=0 " in disabled and "local_files=0 " in disabled
    assert "ag connected=false " in disabled and "7d_used_c=0 " in disabled, disabled
    assert all(p.read_bytes() == data for p, data in originals.items())


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 macOS/tests/logs_test.py path/to/HemoQuota")
    with tempfile.TemporaryDirectory(prefix="hq-test-") as folder:
        check(Path(sys.argv[1]).resolve(strict=True), Path(folder).resolve())
    print("Offline log and ledger tests passed")
