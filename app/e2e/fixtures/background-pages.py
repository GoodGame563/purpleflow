#!/usr/bin/env python3
"""Deterministic JSON page fixture for ACCEPT-02 background import runs."""

import argparse
import json
import os
from pathlib import Path
import re
import sys
import time
from datetime import datetime, timezone
from typing import Any, Callable


PAGE_SIZE = 3
GATE_TIMEOUT_SECONDS = 45.0
CURSOR_PATTERN = re.compile(r"(?:0|[1-9][0-9]*)\Z", re.ASCII)
PROJECT_ROOT = Path(__file__).resolve().parents[3]


class FixtureError(Exception):
    pass


class DuplicateJsonKey(ValueError):
    pass


def unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise DuplicateJsonKey(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def resolve_external_path(raw: str, label: str, must_exist: bool) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        raise FixtureError(f"{label} path must be absolute")
    try:
        resolved = path.resolve(strict=must_exist)
    except OSError as error:
        raise FixtureError(f"{label} path cannot be resolved") from error
    try:
        inside_project = os.path.commonpath((str(PROJECT_ROOT), str(resolved))) == str(PROJECT_ROOT)
    except ValueError:
        inside_project = False
    if inside_project:
        raise FixtureError(f"{label} path must be outside the Git project")
    return resolved


def load_records(source: Path) -> list[dict[str, Any]]:
    if not source.is_file():
        raise FixtureError("source must be a JSON dataset file")
    try:
        value = json.loads(source.read_text(encoding="utf-8"), object_pairs_hook=unique_json_object)
    except (OSError, UnicodeError, ValueError) as error:
        raise FixtureError("source is not readable UTF-8 JSON") from error
    if not isinstance(value, list):
        raise FixtureError("source dataset must be a JSON array")
    records: list[dict[str, Any]] = []
    for index, record in enumerate(value):
        if not isinstance(record, dict) or set(record) != {"id", "version", "value"}:
            raise FixtureError(f"dataset record {index} must contain exactly id, version, and value")
        if not isinstance(record["id"], str) or not record["id"] or len(record["id"]) > 512:
            raise FixtureError(f"dataset record {index} has an invalid id")
        if not isinstance(record["version"], str) or not record["version"] or len(record["version"]) > 512:
            raise FixtureError(f"dataset record {index} has an invalid version")
        try:
            json.dumps(record["value"], ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as error:
            raise FixtureError(f"dataset record {index} value is not JSON") from error
        records.append(record)
    return records


def append_event(log: Path, event: dict[str, Any]) -> None:
    try:
        with log.open("a", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps(event, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
    except (OSError, TypeError, ValueError) as error:
        raise FixtureError("cannot append the explicit run log") from error


def parse_request(raw: str) -> tuple[Any, Any]:
    try:
        request = json.loads(raw, object_pairs_hook=unique_json_object)
    except ValueError as error:
        raise FixtureError("stdin must be a JSON object containing only cursor") from error
    cursor_for_log = None
    if isinstance(request, dict) and set(request) == {"cursor"}:
        value = request["cursor"]
        if value is None or isinstance(value, str):
            cursor_for_log = value
    if not isinstance(request, dict) or set(request) != {"cursor"}:
        raise FixtureError("stdin must be a JSON object containing only cursor")
    cursor = request["cursor"]
    if cursor is not None and (not isinstance(cursor, str) or not CURSOR_PATTERN.fullmatch(cursor)):
        raise FixtureError("cursor must be null or a canonical nonnegative integer string")
    return cursor, cursor_for_log


def cursor_offset(cursor: str | None, record_count: int) -> int:
    if cursor is None:
        return 0
    if len(cursor) > len(str(record_count)):
        raise FixtureError("cursor is beyond the end of the dataset")
    offset = int(cursor)
    if offset > record_count:
        raise FixtureError("cursor is beyond the end of the dataset")
    return offset


def wait_for_gate(
    gate: Path,
    timeout_seconds: float = GATE_TIMEOUT_SECONDS,
    monotonic: Callable[[], float] = time.monotonic,
    sleeper: Callable[[float], None] = time.sleep,
) -> None:
    deadline = monotonic() + timeout_seconds
    while gate.exists():
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise FixtureError("gate did not clear before the 45-second timeout")
        sleeper(min(0.05, remaining))


def page_for(records: list[dict[str, Any]], offset: int) -> dict[str, Any]:
    end = min(offset + PAGE_SIZE, len(records))
    page_records = records[offset:end]
    if not page_records:
        return {"records": [], "nextCursor": None, "done": True}
    return {"records": page_records, "nextCursor": str(end), "done": end == len(records)}


def run() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="absolute JSON dataset path outside the Git project")
    parser.add_argument("--log", required=True, help="absolute JSONL run log path outside the Git project")
    parser.add_argument("--gate", help="optional absolute gate path outside the Git project")
    args = parser.parse_args()

    started = False
    log: Path | None = None
    input_cursor: Any = None
    try:
        source = resolve_external_path(args.source, "source", must_exist=True)
        log = resolve_external_path(args.log, "log", must_exist=False)
        gate = resolve_external_path(args.gate, "gate", must_exist=False) if args.gate is not None else None
        if source == log or (gate is not None and gate in {source, log}):
            raise FixtureError("source, log, and gate must be separate paths")
        records = load_records(source)

        request_text = sys.stdin.read()
        try:
            request_value = json.loads(request_text, object_pairs_hook=unique_json_object)
        except ValueError:
            request_value = None
        if isinstance(request_value, dict) and set(request_value) == {"cursor"}:
            candidate = request_value["cursor"]
            if candidate is None or isinstance(candidate, str):
                input_cursor = candidate
        start_event = {
            "event": "start",
            "utc": utc_now(),
            "pid": os.getpid(),
            "parentPid": os.getppid(),
            "inputCursor": input_cursor,
            "returnedIds": None,
            "nextCursor": None,
            "done": None,
        }
        append_event(log, start_event)
        started = True

        cursor, _ = parse_request(request_text)
        offset = cursor_offset(cursor, len(records))
        if gate is not None:
            wait_for_gate(gate)
        page = page_for(records, offset)
        finish_event = {
            "event": "finish",
            "utc": utc_now(),
            "pid": os.getpid(),
            "parentPid": os.getppid(),
            "inputCursor": cursor,
            "returnedIds": [record["id"] for record in page["records"]],
            "nextCursor": page["nextCursor"],
            "done": page["done"],
        }
        sys.stdout.write(json.dumps(page, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n")
        sys.stdout.flush()
        append_event(log, finish_event)
        return 0
    except FixtureError as error:
        if started and log is not None:
            try:
                append_event(
                    log,
                    {
                        "event": "finish",
                        "utc": utc_now(),
                        "pid": os.getpid(),
                        "parentPid": os.getppid(),
                        "inputCursor": input_cursor,
                        "returnedIds": [],
                        "nextCursor": None,
                        "done": None,
                        "error": str(error),
                    },
                )
            except FixtureError:
                pass
        print(f"background-pages: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(run())
