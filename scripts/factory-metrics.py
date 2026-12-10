#!/usr/bin/env python3
"""Calculate an offline Software Factory scorecard from explicit release records."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
from statistics import median
import sys

DAY = 86_400


def instant(value: object, field: str, *, optional: bool = True) -> datetime | None:
    if value is None and optional:
        return None
    if not isinstance(value, str) or "T" not in value:
        raise ValueError(f"{field}: expected timezone-aware ISO 8601 timestamp")
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(f"{field}: invalid ISO 8601 timestamp") from None
    if result.utcoffset() is None:
        raise ValueError(f"{field}: timezone is required")
    return result.astimezone(timezone.utc)


def rows(data: dict, key: str, fields: set[str]) -> list[dict]:
    values = data.get(key, [])
    if not isinstance(values, list):
        raise ValueError(f"{key}: expected a list")
    seen: set[str] = set()
    for row in values:
        if not isinstance(row, dict) or row.keys() - fields:
            raise ValueError(f"{key}: unexpected object or field")
        key_id = row.get("id")
        if not isinstance(key_id, str) or not key_id.strip() or key_id in seen:
            raise ValueError(f"{key}: id must be nonempty and unique")
        seen.add(key_id)
    return values


def explicit_bool(value: object, field: str) -> bool | None:
    if value is not None and type(value) is not bool:
        raise ValueError(f"{field}: expected boolean or null")
    return value


def intervention(value: object, field: str) -> int | None:
    if value is None:
        return None
    if type(value) is not int or value < 0:
        raise ValueError(f"{field}: expected nonnegative integer or null")
    return value


def duration(first: datetime | None, last: datetime | None, field: str) -> float | None:
    if first is None or last is None:
        return None
    elapsed = (last - first).total_seconds()
    if elapsed < 0:
        raise ValueError(f"{field}: timestamps are out of order")
    return elapsed


def durations(values: list[float | None]) -> dict:
    known = [v for v in values if v is not None]
    return {
        "p50_seconds": round(median(known), 3) if known else None,
        "known": len(known),
        "unknown": len(values) - len(known),
    }


def counts(values: list[int | None]) -> dict:
    known = [v for v in values if v is not None]
    return {
        "observed_total": sum(known) if known else None,
        "known": len(known),
        "unknown": len(values) - len(known),
    }


def calculate(data: object) -> dict:
    if not isinstance(data, dict):
        raise ValueError("expected an object")
    top_fields = {
        "window_start",
        "window_end",
        "deployment_coverage_complete",
        "deployments",
        "incidents",
    }
    if data.keys() - top_fields:
        raise ValueError("unrecognized input field")
    start = instant(data.get("window_start"), "window_start", optional=False)
    end = instant(data.get("window_end"), "window_end", optional=False)
    if end <= start:
        raise ValueError("window_end must follow window_start")
    coverage = explicit_bool(data.get("deployment_coverage_complete"), "deployment_coverage_complete")
    deploys = rows(
        data,
        "deployments",
        {"id", "kind", "requested_at", "deployed_at", "human_interventions"},
    )
    incidents = rows(
        data,
        "incidents",
        {"id", "impact_started_at", "detected_at", "restored_at", "human_interventions", "autonomous"},
    )

    change_leads = []
    release_interventions = []
    deployment_count = rollback_count = unassigned_deployments = 0
    for d in deploys:
        label = "deployment " + d["id"]
        point = instant(d.get("deployed_at"), label + " deployed_at")
        requested = instant(d.get("requested_at"), label + " requested_at")
        lead = duration(requested, point, label)
        humans = intervention(d.get("human_interventions"), label + " human_interventions")
        kind = d.get("kind")
        if kind not in ("change", "rollback"):
            raise ValueError(f"{label}: kind must be change or rollback")
        if point is None:
            unassigned_deployments += 1
            continue
        if start <= point < end:
            deployment_count += 1
            release_interventions.append(humans)
            if kind == "change":
                change_leads.append(lead)
            else:
                rollback_count += 1

    if coverage is True and unassigned_deployments:
        raise ValueError("complete deployment coverage cannot contain records without deployed_at")

    incident_detect = []
    incident_recover = []
    incident_interventions = []
    restored = autonomous_yes = autonomous_no = autonomous_unknown = no_detection_at = 0
    for i in incidents:
        label = "incident " + i["id"]
        impact_at = instant(i.get("impact_started_at"), label + " impact_started_at")
        detected_at = instant(i.get("detected_at"), label + " detected_at")
        restored_at = instant(i.get("restored_at"), label + " restored_at")
        detection_elapsed = duration(impact_at, detected_at, label + " detection")
        recovery_elapsed = duration(detected_at, restored_at, label + " recovery")
        duration(impact_at, restored_at, label + " impact")
        humans = intervention(i.get("human_interventions"), label + " human_interventions")
        autonomous = explicit_bool(i.get("autonomous"), label + " autonomous")
        if autonomous is True and (restored_at is None or humans != 0):
            raise ValueError(f"{label}: autonomous recovery needs restoration and zero human interventions")
        if detected_at is None:
            no_detection_at += 1
            continue
        if not start <= detected_at < end:
            continue
        incident_detect.append(detection_elapsed)
        # The report is as of window_end. Do not credit a restoration observed afterward.
        in_window = restored_at is not None and restored_at < end
        incident_recover.append(recovery_elapsed if in_window else None)
        incident_interventions.append(humans if in_window else None)
        if in_window:
            restored += 1
            if autonomous is True:
                autonomous_yes += 1
            elif autonomous is False or (humans is not None and humans > 0):
                autonomous_no += 1
            else:
                autonomous_unknown += 1

    attribution_known = autonomous_yes + autonomous_no
    return {
        "schema": 1,
        "window": {
            "start_utc": start.isoformat(),
            "end_utc_exclusive": end.isoformat(),
        },
        "lead_time": durations(change_leads),
        "deployment_frequency": {
            "observed_deployments": deployment_count,
            "observed_change_deployments": deployment_count - rollback_count,
            "observed_rollback_deployments": rollback_count,
            "unassigned_no_timestamp": unassigned_deployments,
            "per_day": round(deployment_count * DAY / (end - start).total_seconds(), 4)
            if coverage is True
            else None,
            "coverage_complete": coverage,
        },
        "detection_time": durations(incident_detect),
        "recovery_time": durations(incident_recover),
        "human_interventions": {
            "notes": "Release and incident totals may overlap; do not add them.",
            "deployments": counts(release_interventions),
            "incidents": counts(incident_interventions),
        },
        "autonomous_resolution": {
            "restored": restored,
            "not_restored_at_window_end": len(incident_recover) - restored,
            "unassigned_no_detection_timestamp": no_detection_at,
            "yes": autonomous_yes,
            "no": autonomous_no,
            "unknown_attribution": autonomous_unknown,
            "fraction_of_known_restorations": round(autonomous_yes / attribution_known, 4)
            if attribution_known
            else None,
        },
    }


def render_markdown(report: dict) -> str:
    def display(value: object, unit: str = "") -> str:
        return "unavailable" if value is None else f"{value}{unit}"

    def time_row(key: str, label: str) -> str:
        item = report[key]
        return f"| {label} | {display(item['p50_seconds'], ' s')} | {item['known']} known / {item['unknown']} unknown |"

    frequency = report["deployment_frequency"]
    humans = report["human_interventions"]
    auto = report["autonomous_resolution"]
    window = report["window"]
    auto_known = auto["yes"] + auto["no"]
    auto_result = f"{auto['yes']} of {auto_known} known" if auto_known else "unavailable"
    return "\n".join(
        [
            "## Software Factory metrics",
            "",
            f"UTC window: `{window['start_utc']}` to `{window['end_utc_exclusive']}` (exclusive).",
            "",
            "| Signal | Value | Basis |",
            "|---|---:|---|",
            time_row("lead_time", "Request → change deployment (median)"),
            (
                f"| Deployment frequency | {display(frequency['per_day'], ' per day')} | "
                f"{frequency['observed_deployments']} observed; "
                f"{frequency['observed_rollback_deployments']} rollbacks |"
            ),
            time_row("detection_time", "Impact → detection (median)"),
            time_row("recovery_time", "Detection → restored (median)"),
            *[
                f"| Human interventions ({label}) | {display(humans[label]['observed_total'])} | "
                f"{humans[label]['known']} known / {humans[label]['unknown']} unknown |"
                for label in ("deployments", "incidents")
            ],
            (
                f"| Autonomous resolution | {auto_result} | "
                f"{auto['unknown_attribution']} unknown attribution; "
                f"{auto['not_restored_at_window_end']} still open |"
            ),
            "",
            humans["notes"],
            "",
        ]
    )


def import_release_events(data: object, files: list[Path]) -> dict:
    """Convert immutable CI artifacts to minimum-evidence observations; no network I/O."""
    if not isinstance(data, dict):
        raise ValueError("expected an object")
    if not files:
        return data
    by_run: dict[tuple[str, str], dict] = {}
    deploys: dict[str, dict] = {}
    published: dict[tuple[str, str, str], tuple[str, str]] = {}
    confirmed: dict[tuple[str, str, str], tuple[str, str | None]] = {}
    seen: set[tuple] = set()
    for file in files:
        for line in file.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            item = json.loads(line)
            if not isinstance(item, dict):
                raise ValueError("release artifact record is not an object")
            event = item.get("event")
            if event not in ("published", "production_verified", "detected", "recovered", "unresolved"):
                continue
            stamp = instant(item.get("at"), "release artifact at", optional=False).isoformat()
            run = str(item.get("run_id", ""))
            run_attempt = str(item.get("run_attempt", 1))
            if not run.isascii() or not run.isdecimal() or not run_attempt.isascii() or not run_attempt.isdecimal():
                raise ValueError("invalid release run ID")
            attempt = str(item.get("attempt", 1))
            if attempt not in ("1", "2"):
                raise ValueError("invalid release attempt")
            page_sha = item.get("pages_sha")
            if not isinstance(page_sha, str) or len(page_sha) != 40 or not all(
                c in "0123456789abcdef" for c in page_sha
            ):
                page_sha = None
            identity = (run, run_attempt, attempt, event, stamp, page_sha)
            if identity in seen:
                continue
            seen.add(identity)
            run_data = by_run.setdefault((run, run_attempt), {"detect": [], "recover": [], "unresolved": []})
            publication_id = (run, run_attempt, attempt)
            if event == "published":
                if page_sha is None:
                    raise ValueError("published release is missing its immutable Pages SHA")
                new = (stamp, page_sha)
                if publication_id in published and published[publication_id] != new:
                    raise ValueError("conflicting publication records")
                published[publication_id] = new
            elif event == "detected":
                run_data["detect"].append(stamp)
            elif event == "unresolved":
                run_data["unresolved"].append(stamp)
            if event in ("production_verified", "recovered"):
                new = (stamp, page_sha)
                if publication_id in confirmed and confirmed[publication_id] != new:
                    raise ValueError("conflicting verification records")
                confirmed[publication_id] = new
                if event == "recovered":
                    run_data["recover"].append(stamp)

    # A push is not a deployment. Count only uploads whose live bytes were verified.
    for key in published.keys() & confirmed.keys():
        published_at, published_sha = published[key]
        verified_at, verified_sha = confirmed[key]
        if verified_sha is not None and verified_sha != published_sha:
            raise ValueError("live verification disagrees with published Pages SHA")
        duration(instant(published_at, "published at"), instant(verified_at, "verified at"), "release")
        row = {
            "id": f"pages-{published_sha}",
            "kind": "change" if key[-1] == "1" else "rollback",
            "deployed_at": verified_at,
        }
        if published_sha in deploys and deploys[published_sha] != row:
            raise ValueError("conflicting live observations for a Pages SHA")
        deploys[published_sha] = row

    incidents = []
    for (run_id, run_attempt), run_data in sorted(by_run.items()):
        if not any(run_data.values()):
            continue
        recovered = min(run_data["recover"], default=None)
        detected = min(run_data["detect"], default=None)
        incidents.append({"id": f"pages-run-{run_id}-{run_attempt}", "detected_at": detected, "restored_at": recovered})

    # Other evidence may enrich a generated row by exact ID, but may not disagree
    # on facts the workflow artifact explicitly recorded.
    def merge(existing: list, derived: list[dict]) -> list:
        if not isinstance(existing, list):
            raise ValueError("expected a list of records")
        validated = rows({"records": existing}, "records", {
            "id", "kind", "requested_at", "deployed_at", "human_interventions",
            "impact_started_at", "detected_at", "restored_at", "autonomous",
        })
        result = {row["id"]: dict(row) for row in validated}
        for entry in derived:
            combined = result.setdefault(entry["id"], {})
            for key, value in entry.items():
                if value is None:
                    continue
                prior = combined.get(key)
                if prior is not None and prior != value:
                    if not key.endswith("_at") or instant(prior, key) != instant(value, key):
                        raise ValueError(f"release evidence contradicts record {entry['id']} field {key}")
                combined[key] = value
        return list(result.values())

    return {
        **data,
        "deployments": merge(data.get("deployments", []), list(deploys.values())),
        "incidents": merge(data.get("incidents", []), incidents),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="JSON file with the evidence records")
    parser.add_argument("--release-events", type=Path, action="append", default=[],
                        help="optional NDJSON artifact from the production Pages release (repeatable)")
    parser.add_argument("--format", choices=("json", "markdown"), default="json")
    args = parser.parse_args()
    try:
        data = json.loads(args.input.read_text(encoding="utf-8"))
        report = calculate(import_release_events(data, args.release_events))
    except (OSError, ValueError) as exc:
        print(f"factory metrics: {exc}", file=sys.stderr)
        return 2
    print(
        render_markdown(report)
        if args.format == "markdown"
        else json.dumps(report, indent=2, ensure_ascii=False)
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
