#!/usr/bin/env python3
"""Hard-kill/restart test for the durable outbox, shared by all three PoCs.

The harness starts the actual server executable (not go run/npm/mvn wrappers),
blocks a dispatch transaction inside PostgreSQL, SIGKILLs that server, verifies
rollback, waits for lease expiry, restarts the same executable and verifies
one durable inbox row plus idempotent client retry.
"""
import argparse
import hashlib
import hmac
from http.client import HTTPConnection
import json
import os
import platform
import secrets
import shlex
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def psql(database_url, sql, capture=True):
    result = subprocess.run(
        ["psql", database_url, "-X", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql],
        check=True, text=True, stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE,
    )
    return result.stdout.strip() if capture else ""


TEST_TOKENS = {}

def auth_headers(account):
    token = TEST_TOKENS.get(account)
    if token:
        return {"Authorization": f"Bearer {token}"}
    return {"X-Test-Account": account}


def ensure_test_sessions(database_url):
    for account in ("alice", "bob", "carol", "mallory"):
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        display_name = account.capitalize()
        psql(database_url, f"""
          INSERT INTO accounts(id,username,password_hash,display_name)
          VALUES ('{account}','{account}','test-only-not-a-password-hash','{display_name}')
          ON CONFLICT(id) DO UPDATE SET
            username=EXCLUDED.username,
            password_hash=EXCLUDED.password_hash,
            display_name=EXCLUDED.display_name;
          INSERT INTO sessions(token_hash,account_id,expires_at)
          VALUES ('{token_hash}','{account}',now()+interval '1 day')
          ON CONFLICT(token_hash) DO UPDATE SET
            account_id=EXCLUDED.account_id,
            expires_at=EXCLUDED.expires_at,
            revoked_at=NULL;
        """)
        TEST_TOKENS[account] = token
        os.environ[f"JETSON_TEST_TOKEN_{account.upper()}"] = token


def assert_rate_limit_enforced(database_url, base_url):
    secret = os.environ.get("RATE_LIMIT_HASH_SECRET") or database_url or "jetson-rate-limit-development-only"
    scale = float(os.environ.get("JETSON_TEST_RATE_LIMIT_SCALE", "1")) if os.environ.get("NODE_ENV") == "test" else 1.0
    key = "account:message-write:alice"
    bucket_key = hmac.new(secret.encode("utf-8"), key.encode("utf-8"), hashlib.sha256).hexdigest()
    capacity = 30 * scale
    refill = 1 * scale
    psql(database_url, f"""
      INSERT INTO api_rate_limit_buckets(bucket_key,tokens,capacity,refill_per_second,refilled_at,updated_at,last_allowed)
      VALUES ('{bucket_key}',0,{capacity},{refill},statement_timestamp()+interval '1 day',statement_timestamp(),FALSE)
      ON CONFLICT(bucket_key) DO UPDATE SET
        tokens=0,
        capacity=EXCLUDED.capacity,
        refill_per_second=EXCLUDED.refill_per_second,
        refilled_at=statement_timestamp()+interval '1 day',
        updated_at=statement_timestamp(),
        last_allowed=FALSE;
    """)
    try:
        status, body = http(
            base_url, "POST", "/v1/conversations/rate-limit-probe/messages", "alice",
            {"operation_key": "rate-limit-probe-" + uuid.uuid4().hex, "payload": "probe"}
        )
        if status != 429 or not isinstance(body, dict) or body.get("error") != "rate limit exceeded":
            raise RuntimeError(f"shared message-write rate limit was not enforced: status={status}, body={body}")
        return {"status": status, "retry_after_seconds": body.get("retry_after_seconds"), "bucket_key_hmac_prefix": bucket_key[:12]}
    finally:
        psql(database_url, f"DELETE FROM api_rate_limit_buckets WHERE bucket_key='{bucket_key}'")


def http(base, method, path, account=None, payload=None, timeout=5):
    data = None if payload is None else json.dumps(payload).encode()
    headers = {"Content-Type": "application/json"}
    if account:
        headers.update(auth_headers(account))
    req = urllib.request.Request(base.rstrip("/") + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raw = error.read()
        return error.code, json.loads(raw) if raw else None


def wait_health(base, process, log_path, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"server exited with {process.returncode}; see {log_path}")
        try:
            status, _ = http(base, "GET", "/healthz", account="alice", timeout=1)
            if status in (200, 204):
                return
        except Exception:
            pass
        time.sleep(0.25)
    raise TimeoutError(f"server did not become healthy; see {log_path}")


def start_server(command, env, log_path):
    log = open(log_path, "ab", buffering=0)
    process = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT,
                               start_new_session=True)
    return process, log


def stop_server(process, log, hard=False):
    if process.poll() is None:
        if hard:
            os.killpg(process.pid, signal.SIGKILL)
        else:
            process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
    log.close()


def post_without_reading_response(base, path, account, payload):
    """Send a complete HTTP request and return without consuming the response.

    The caller keeps the socket open until PostgreSQL confirms the commit, then
    closes it without reading the response. This avoids turning an immediate
    client disconnect into an HTTP request-cancellation race before commit.
    """
    parsed = urllib.parse.urlsplit(base)
    connection = HTTPConnection(parsed.hostname, parsed.port, timeout=5)
    body = json.dumps(payload).encode()
    connection.request("POST", path, body=body,
                       headers={"Content-Type": "application/json", **auth_headers(account)})
    return connection


def wait_for_sql_value(database_url, sql, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = psql(database_url, sql)
        if value:
            return value
        time.sleep(0.2)
    raise TimeoutError(f"database value did not appear: {sql}")


def wait_for_sql(database_url, sql, expected, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if psql(database_url, sql) == expected:
            return
        time.sleep(0.2)
    raise TimeoutError(f"database condition not reached: {sql}")


def proc_snapshot(pid):
    """Linux /proc RSS and CPU counters for the server process."""
    try:
        status = open(f"/proc/{pid}/status", encoding="utf-8").read()
        stat = open(f"/proc/{pid}/stat", encoding="utf-8").read().split()
        rss_kib = int(next(line.split()[1] for line in status.splitlines()
                           if line.startswith("VmRSS:")))
        return {"rss_kib": rss_kib, "cpu_ticks": int(stat[13]) + int(stat[14])}
    except (OSError, StopIteration, ValueError, IndexError):
        return None


def run_contract_and_sample(args, process):
    command = [sys.executable, args.contract_harness, "--base-url", args.base_url,
               "--rounds", str(args.rounds), "--per-round", str(args.per_round),
               "--concurrent-rounds", "3", "--soak-seconds", "30", "--soak-concurrency", "16"]
    started = time.monotonic()
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    peak_rss = 0
    rss_samples = []
    cpu_start = proc_snapshot(process.pid)
    while child.poll() is None:
        snap = proc_snapshot(process.pid)
        if snap:
            peak_rss = max(peak_rss, snap["rss_kib"])
            rss_samples.append(snap["rss_kib"])
        time.sleep(0.2)
    stdout, stderr = child.communicate()
    elapsed = round(time.monotonic() - started, 3)
    if child.returncode != 0:
        raise RuntimeError(f"shared contract/benchmark failed:\n{stdout}\n{stderr}")
    final = proc_snapshot(process.pid)
    cpu_ticks = None
    if cpu_start and final:
        cpu_ticks = max(0, final["cpu_ticks"] - cpu_start["cpu_ticks"])
    clock_ticks = os.sysconf("SC_CLK_TCK")
    cpu_seconds = (cpu_ticks / clock_ticks) if cpu_ticks is not None else None
    cpu_percent_one_core = (cpu_seconds / elapsed * 100) if cpu_seconds is not None and elapsed else None
    logical_cpus = os.cpu_count() or 1
    return {
        "elapsed_seconds": elapsed,
        "peak_server_rss_kib_sampled": peak_rss,
        "mean_server_rss_kib_sampled": round(sum(rss_samples) / len(rss_samples), 1) if rss_samples else None,
        "rss_sample_count": len(rss_samples),
        "server_cpu_ticks_delta": cpu_ticks,
        "server_cpu_seconds": round(cpu_seconds, 3) if cpu_seconds is not None else None,
        "server_cpu_percent_one_core": round(cpu_percent_one_core, 2) if cpu_percent_one_core is not None else None,
        "server_cpu_percent_host": round(cpu_percent_one_core / logical_cpus, 2) if cpu_percent_one_core is not None else None,
        "kernel_clock_ticks_per_second": clock_ticks,
        "runtime_environment": {"platform": platform.platform(), "logical_cpus": logical_cpus},
        "contract_and_latency_probe": json.loads(stdout),
        "resource_metric_note": "Linux /proc sampling of the direct server PID every 200ms; excludes PostgreSQL and is runner-specific. CPU percentage is derived from process CPU ticks divided by elapsed wall time; one-core and whole-host-normalized figures are both reported.",
    }


def run_outbox_drain_benchmark(database_url, queue_size=5000, timeout=120):
    """Measure worker-only drain rate from the same pre-seeded queue size.

    The server stays up, but no HTTP load is generated during this phase. The
    benchmark is run before the concurrent API soak so its queue starts empty.
    """
    token = uuid.uuid4().hex
    conversation = "drain-bench-" + token
    message_prefix = "drain-msg-" + token + "-"
    psql(database_url, f"""
      BEGIN;
      INSERT INTO conversations(id) VALUES ('{conversation}');
      INSERT INTO messages(id,conversation_id,sender_id,operation_key,payload,position)
      SELECT '{message_prefix}' || n, '{conversation}', 'drain-bench-sender',
             'drain-op-{token}-' || n, 'outbox worker drain benchmark', n
      FROM generate_series(1,{int(queue_size)}) AS series(n);
      INSERT INTO delivery_outbox(message_id,recipient_id)
      SELECT id, 'drain-bench-recipient' FROM messages
      WHERE conversation_id='{conversation}';
      COMMIT;
    """)
    started = time.monotonic()
    deadline = started + timeout
    last_snapshot = {"completed": 0, "open": queue_size, "terminal_failure": 0}
    while time.monotonic() < deadline:
        raw = psql(database_url, f"""
          SELECT json_build_object(
            'completed', count(*) FILTER (WHERE o.state='completed'),
            'open', count(*) FILTER (WHERE o.state IN ('pending','processing','retry_wait')),
            'terminal_failure', count(*) FILTER (WHERE o.state='terminal_failure')
          )::text
          FROM delivery_outbox o JOIN messages m ON m.id=o.message_id
          WHERE m.conversation_id='{conversation}'
        """)
        last_snapshot = json.loads(raw)
        if last_snapshot["terminal_failure"]:
            raise RuntimeError(f"outbox drain benchmark reached terminal failures: {last_snapshot}")
        if last_snapshot["completed"] == queue_size and last_snapshot["open"] == 0:
            break
        time.sleep(0.25)
    else:
        raise TimeoutError(f"outbox drain benchmark timed out after {timeout}s: {last_snapshot}")

    elapsed = round(time.monotonic() - started, 3)
    p95_raw = psql(database_url, f"""
      SELECT json_build_object(
        'p95_completed_delivery_ms', COALESCE(
          percentile_cont(0.95) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (o.completed_at-o.created_at))*1000
          ) FILTER (WHERE o.state='completed'), 0
        )
      )::text
      FROM delivery_outbox o JOIN messages m ON m.id=o.message_id
      WHERE m.conversation_id='{conversation}'
    """)
    p95 = json.loads(p95_raw)["p95_completed_delivery_ms"]
    psql(database_url, f"DELETE FROM conversations WHERE id='{conversation}'")
    return {
        "queue_size": queue_size,
        "completed": last_snapshot["completed"],
        "terminal_failure": last_snapshot["terminal_failure"],
        "elapsed_seconds": elapsed,
        "dispatches_per_second": round(queue_size / elapsed, 2) if elapsed else None,
        "p95_completed_delivery_ms": round(float(p95), 3),
        "note": "Fixed pre-seeded queue; no concurrent HTTP load during drain. Hosted-runner and PostgreSQL variance still apply.",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--database-url", required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--contract-harness", required=True)
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--per-round", type=int, default=100)
    parser.add_argument("--output", default="crash-recovery-results.json")
    parser.add_argument("--log", default="crash-recovery-server.log")
    parser.add_argument("--server-command", nargs=argparse.REMAINDER, required=True)
    args = parser.parse_args()
    command = args.server_command
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        parser.error("--server-command must be followed by an executable and arguments")

    env = os.environ.copy()
    env["DATABASE_URL"] = args.database_url
    env["TEST_DATABASE_URL"] = args.database_url
    env["LISTEN_ADDR"] = env.get("LISTEN_ADDR", ":8080")
    env["PORT"] = env.get("PORT", "8081")
    env["SERVER_PORT"] = env.get("SERVER_PORT", "8082")
    conversation = "crash-room"
    operation_key = "hard-crash-" + str(uuid.uuid4())
    payload = "crash-recovery-payload-" + str(uuid.uuid4())
    process = None
    log = None
    evidence = {"harness_version": 2, "test": "hard-process-kill-during-recipient-inbox-transaction",
                "server_command": command, "operation_key": operation_key}

    try:
        process, log = start_server(command, env, args.log)
        wait_health(args.base_url, process, args.log)
        ensure_test_sessions(args.database_url)
        evidence["rate_limit_probe"] = assert_rate_limit_enforced(args.database_url, args.base_url)

        # Isolated disposable test fixture and trigger: only this conversation pauses.
        psql(args.database_url, f"""
          DELETE FROM conversations WHERE id='{conversation}';
          INSERT INTO conversations(id) VALUES ('{conversation}');
          INSERT INTO conversation_members(conversation_id,account_id)
            VALUES ('{conversation}','alice'),('{conversation}','bob');
          CREATE OR REPLACE FUNCTION jetson_crash_pause_dispatch() RETURNS trigger
          LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM pg_sleep(5);
            RETURN NEW;
          END $$;
          DROP TRIGGER IF EXISTS jetson_crash_pause_dispatch_trigger ON recipient_inbox;
          CREATE TRIGGER jetson_crash_pause_dispatch_trigger
          BEFORE INSERT ON recipient_inbox
          FOR EACH ROW WHEN (NEW.conversation_id = '{conversation}')
          EXECUTE FUNCTION jetson_crash_pause_dispatch();
        """)
        status, message = http(args.base_url, "POST",
            f"/v1/conversations/{conversation}/messages", "alice",
            {"operation_key": operation_key, "payload": payload})
        if status != 202:
            raise AssertionError(f"send failed before crash injection: HTTP {status}, {message}")
        message_id = message["message_id"]
        evidence["message_id"] = message_id

        wait_for_sql(args.database_url,
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' "
            "AND datname=current_database()", "1", timeout=20)
        evidence["dispatch_pause_observed"] = True
        stop_server(process, log, hard=True)
        process = None
        log = None
        evidence["server_sigkill_confirmed"] = True

        # The in-flight inbox insert and outbox completion share one transaction.
        inbox_after_kill = psql(args.database_url,
            f"SELECT count(*) FROM recipient_inbox WHERE message_id='{message_id}'")
        outbox_state = psql(args.database_url,
            f"SELECT state FROM delivery_outbox WHERE message_id='{message_id}'")
        if inbox_after_kill != "0" or outbox_state != "processing":
            raise AssertionError(f"crash did not roll back dispatch atomically: inbox={inbox_after_kill}, outbox={outbox_state}")
        evidence["post_kill"] = {"recipient_inbox_rows": int(inbox_after_kill),
                                 "outbox_state": outbox_state}

        psql(args.database_url, """
          DROP TRIGGER IF EXISTS jetson_crash_pause_dispatch_trigger ON recipient_inbox;
          DROP FUNCTION IF EXISTS jetson_crash_pause_dispatch();
        """)
        lease_remaining = psql(args.database_url,
            f"SELECT GREATEST(0,CEIL(EXTRACT(EPOCH FROM (lease_until-clock_timestamp()))))::int "
            f"FROM delivery_outbox WHERE message_id='{message_id}'")
        remaining_seconds = int(lease_remaining or "0")
        if remaining_seconds < 1:
            raise AssertionError("worker lease expired before SIGKILL; crash test did not exercise an unexpired lease")
        wait_seconds = remaining_seconds + 2
        evidence["lease_remaining_at_kill_seconds"] = remaining_seconds
        evidence["lease_expiry_wait_seconds"] = wait_seconds
        time.sleep(wait_seconds)

        process, log = start_server(command, env, args.log)
        wait_health(args.base_url, process, args.log)
        wait_for_sql(args.database_url,
            f"SELECT state FROM delivery_outbox WHERE message_id='{message_id}'",
            "completed", timeout=35)
        recovered_inbox = psql(args.database_url,
            f"SELECT count(*) FROM recipient_inbox WHERE message_id='{message_id}' AND recipient_id='bob'")
        if recovered_inbox != "1":
            raise AssertionError(f"expected exactly one recovered inbox row, got {recovered_inbox}")
        status, retry = http(args.base_url, "POST",
            f"/v1/conversations/{conversation}/messages", "alice",
            {"operation_key": operation_key, "payload": payload})
        if status != 202 or retry["message_id"] != message_id:
            raise AssertionError(f"idempotent retry after restart failed: HTTP {status}, {retry}")
        evidence["recovery"] = {"outbox_state": "completed", "recipient_inbox_rows": 1,
                                "retry_returns_original_message": True}
        evidence["crash_recovery"] = "PASS"

        # Second boundary: the worker has committed its lease claim, but its
        # recipient-inbox INSERT is blocked before dispatch can begin.
        claim_conversation = "claim-crash-room"
        claim_operation_key = "claim-crash-" + str(uuid.uuid4())
        claim_payload = "claim-crash-payload-" + str(uuid.uuid4())
        psql(args.database_url, f"""
          DELETE FROM conversations WHERE id='{claim_conversation}';
          INSERT INTO conversations(id) VALUES ('{claim_conversation}');
          INSERT INTO conversation_members(conversation_id,account_id)
            VALUES ('{claim_conversation}','alice'),('{claim_conversation}','bob');
        """)
        lock_holder = subprocess.Popen(
            ["psql", args.database_url, "-X", "-v", "ON_ERROR_STOP=1", "-c",
             "BEGIN; LOCK TABLE recipient_inbox IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(90);"],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
            start_new_session=True)
        try:
            wait_for_sql(args.database_url,
                "SELECT count(*) FROM pg_locks WHERE relation='recipient_inbox'::regclass "
                "AND mode='AccessExclusiveLock' AND granted", "1", timeout=15)
            status, claim_message = http(args.base_url, "POST",
                f"/v1/conversations/{claim_conversation}/messages", "alice",
                {"operation_key": claim_operation_key, "payload": claim_payload})
            if status != 202:
                raise AssertionError(f"claim-boundary send failed: HTTP {status}, {claim_message}")
            claim_message_id = claim_message["message_id"]
            wait_for_sql(args.database_url,
                f"SELECT state FROM delivery_outbox WHERE message_id='{claim_message_id}'",
                "processing", timeout=20)
            wait_for_sql(args.database_url,
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' "
                "AND query ILIKE '%recipient_inbox%' AND datname=current_database()",
                "1", timeout=20)
            claim_lease_remaining = int(psql(args.database_url,
                f"SELECT GREATEST(0,CEIL(EXTRACT(EPOCH FROM (lease_until-clock_timestamp()))))::int "
                f"FROM delivery_outbox WHERE message_id='{claim_message_id}'") or "0")
            if claim_lease_remaining < 1:
                raise AssertionError("claim lease expired before worker reached blocked inbox insert")
            stop_server(process, log, hard=True)
            process = None
            log = None
            evidence["claim_boundary_sigkill_confirmed"] = True
        finally:
            if lock_holder.poll() is None:
                os.killpg(lock_holder.pid, signal.SIGTERM)
                try:
                    lock_holder.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(lock_holder.pid, signal.SIGKILL)
                    lock_holder.wait(timeout=5)
        claim_inbox_after_kill = psql(args.database_url,
            f"SELECT count(*) FROM recipient_inbox WHERE message_id='{claim_message_id}'")
        claim_outbox_after_kill = psql(args.database_url,
            f"SELECT state FROM delivery_outbox WHERE message_id='{claim_message_id}'")
        if claim_inbox_after_kill != "0" or claim_outbox_after_kill != "processing":
            raise AssertionError("claim-boundary SIGKILL did not preserve the committed claim without an inbox row: "
                                 f"inbox={claim_inbox_after_kill}, outbox={claim_outbox_after_kill}")
        claim_wait_seconds = claim_lease_remaining + 2
        evidence["claim_boundary"] = {
            "server_sigkill_confirmed": True,
            "committed_claim_state_after_kill": claim_outbox_after_kill,
            "recipient_inbox_rows_after_kill": int(claim_inbox_after_kill),
            "lease_remaining_at_kill_seconds": claim_lease_remaining,
            "lease_expiry_wait_seconds": claim_wait_seconds,
        }
        time.sleep(claim_wait_seconds)
        process, log = start_server(command, env, args.log)
        wait_health(args.base_url, process, args.log)
        wait_for_sql(args.database_url,
            f"SELECT state FROM delivery_outbox WHERE message_id='{claim_message_id}'",
            "completed", timeout=35)
        claim_recovered_inbox = psql(args.database_url,
            f"SELECT count(*) FROM recipient_inbox WHERE message_id='{claim_message_id}' AND recipient_id='bob'")
        if claim_recovered_inbox != "1":
            raise AssertionError(f"expected one inbox row after claim-boundary recovery, got {claim_recovered_inbox}")
        status, claim_retry = http(args.base_url, "POST",
            f"/v1/conversations/{claim_conversation}/messages", "alice",
            {"operation_key": claim_operation_key, "payload": claim_payload})
        if status != 202 or claim_retry["message_id"] != claim_message_id:
            raise AssertionError(f"claim-boundary idempotent retry failed: HTTP {status}, {claim_retry}")
        evidence["claim_boundary"]["recovery"] = {
            "outbox_state": "completed", "recipient_inbox_rows": 1,
            "retry_returns_original_message": True,
        }
        evidence["crash_recovery_cases"] = 2

        # Third boundary: the message/outbox transaction commits, but the
        # client intentionally discards the acceptance response and retries
        # after an immediate process kill/restart.
        lost_conversation = "lost-response-room"
        lost_operation_key = "lost-response-" + str(uuid.uuid4())
        lost_payload = "lost-response-payload-" + str(uuid.uuid4())
        psql(args.database_url, f"""
          DELETE FROM conversations WHERE id='{lost_conversation}';
          INSERT INTO conversations(id) VALUES ('{lost_conversation}');
          INSERT INTO conversation_members(conversation_id,account_id)
            VALUES ('{lost_conversation}','alice'),('{lost_conversation}','bob');
        """)
        lost_response_connection = post_without_reading_response(args.base_url,
            f"/v1/conversations/{lost_conversation}/messages", "alice",
            {"operation_key": lost_operation_key, "payload": lost_payload})
        try:
            committed_message_id = wait_for_sql_value(args.database_url,
                f"SELECT id FROM messages WHERE sender_id='alice' AND operation_key='{lost_operation_key}'",
                timeout=20)
        finally:
            # Close only after commit is independently confirmed; never consume
            # the HTTP response, so the client still loses the acceptance result.
            lost_response_connection.close()
        # The client closes without reading the server's acceptance response.
        stop_server(process, log, hard=True)
        process = None
        log = None
        process, log = start_server(command, env, args.log)
        wait_health(args.base_url, process, args.log)
        wait_for_sql(args.database_url,
            f"SELECT state FROM delivery_outbox WHERE message_id='{committed_message_id}'",
            "completed", timeout=35)
        lost_inbox_rows = psql(args.database_url,
            f"SELECT count(*) FROM recipient_inbox WHERE message_id='{committed_message_id}' AND recipient_id='bob'")
        if lost_inbox_rows != "1":
            raise AssertionError(f"lost-response recovery expected one inbox row, got {lost_inbox_rows}")
        status, lost_retry = http(args.base_url, "POST",
            f"/v1/conversations/{lost_conversation}/messages", "alice",
            {"operation_key": lost_operation_key, "payload": lost_payload})
        if status != 202 or lost_retry["message_id"] != committed_message_id:
            raise AssertionError(f"lost-response idempotent retry failed: HTTP {status}, {lost_retry}")
        evidence["lost_acceptance_response"] = {
            "server_sigkill_after_commit": True,
            "client_discarded_acceptance_response": True,
            "durable_message_found_after_restart": True,
            "outbox_state": "completed",
            "recipient_inbox_rows": 1,
            "retry_returns_original_message": True,
        }
        evidence["crash_recovery_cases"] = 3


        # Measure the worker independently from API saturation using a fixed queue.
        evidence["outbox_drain_benchmark"] = run_outbox_drain_benchmark(args.database_url)

        # Standard black-box contract and comparable request-latency probe on room-a.
        # Ensure fixtures exist for all candidates, even when their DB started empty.
        psql(args.database_url, """
          INSERT INTO conversations(id) VALUES ('room-a'),('room-b') ON CONFLICT DO NOTHING;
          INSERT INTO conversation_members(conversation_id,account_id) VALUES
            ('room-a','alice'),('room-a','bob'),('room-b','alice'),('room-b','carol')
          ON CONFLICT DO NOTHING;
        """)
        evidence["performance"] = run_contract_and_sample(args, process)
        outbox_snapshot = psql(args.database_url, """
          SELECT json_build_object(
            'total', count(*),
            'completed', count(*) FILTER (WHERE state='completed'),
            'pending', count(*) FILTER (WHERE state='pending'),
            'processing', count(*) FILTER (WHERE state='processing'),
            'retry_wait', count(*) FILTER (WHERE state='retry_wait'),
            'terminal_failure', count(*) FILTER (WHERE state='terminal_failure'),
            'p95_completed_delivery_ms', COALESCE(
              percentile_cont(0.95) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM (completed_at-created_at))*1000
              ) FILTER (WHERE state='completed'), 0
            ),
            'oldest_open_delivery_age_seconds', COALESCE(
              CEIL(EXTRACT(EPOCH FROM (
                clock_timestamp() - MIN(created_at) FILTER (
                  WHERE state IN ('pending','processing','retry_wait')
                )
              ))), 0
            )
          )::text
          FROM delivery_outbox
        """)
        evidence["outbox_state_after_soak"] = json.loads(outbox_snapshot)
        with open(args.output, "w", encoding="utf-8") as handle:
            json.dump(evidence, handle, indent=2)
        print(json.dumps(evidence, indent=2))
    finally:
        if process is not None:
            stop_server(process, log, hard=False)


if __name__ == "__main__":
    main()
