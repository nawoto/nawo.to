"""Run: python3 -m unittest discover -s tests -p 'test_factory_metrics.py'"""

import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

SPEC = importlib.util.spec_from_file_location(
    "factory_metrics", Path(__file__).resolve().parents[1] / "scripts/factory-metrics.py"
)
metrics = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(metrics)


def utc(day, hour=0):
    return f"2026-12-{day:02}T{hour:02}:00:00Z"


class FactoryMetrics(unittest.TestCase):
    def test_no_evidence_does_not_invent_values(self):
        report = metrics.calculate({"window_start": utc(1), "window_end": utc(10)})
        self.assertIsNone(report["lead_time"]["p50_seconds"])
        self.assertIsNone(report["deployment_frequency"]["per_day"])
        self.assertIsNone(report["human_interventions"]["deployments"]["observed_total"])
        self.assertIsNone(report["autonomous_resolution"]["fraction_of_known_restorations"])

    def test_windowed_evidence_and_unknowns(self):
        report = metrics.calculate(
            {
                "window_start": utc(1),
                "window_end": utc(5),
                "deployment_coverage_complete": True,
                "deployments": [
                    {
                        "id": "change",
                        "kind": "change",
                        "requested_at": "2026-12-01T10:00:00+09:00",
                        "deployed_at": utc(1, 2),
                        "human_interventions": 0,
                    },
                    {"id": "restore", "kind": "rollback", "deployed_at": utc(2), "human_interventions": 2},
                    {"id": "unknown", "kind": "change", "deployed_at": utc(3)},
                    {"id": "after", "kind": "change", "deployed_at": utc(5)},
                ],
                "incidents": [
                    {
                        "id": "auto",
                        "impact_started_at": utc(1, 2),
                        "detected_at": utc(1, 3),
                        "restored_at": utc(2),
                        "human_interventions": 0,
                        "autonomous": True,
                    },
                    {
                        "id": "unknown",
                        "detected_at": utc(2),
                        "restored_at": utc(2, 1),
                    },
                    {
                        "id": "open_at_end",
                        "impact_started_at": utc(4),
                        "detected_at": utc(4),
                        "restored_at": utc(5, 1),
                        "human_interventions": 1,
                    },
                    {"id": "missing_detection", "impact_started_at": utc(2)},
                ],
            }
        )
        self.assertEqual(report["lead_time"], {"p50_seconds": 3600, "known": 1, "unknown": 1})
        self.assertEqual(report["deployment_frequency"]["per_day"], 0.75)
        self.assertEqual(report["deployment_frequency"]["observed_rollback_deployments"], 1)
        self.assertEqual(report["detection_time"], {"p50_seconds": 1800, "known": 2, "unknown": 1})
        self.assertEqual(report["recovery_time"], {"p50_seconds": 39600, "known": 2, "unknown": 1})
        self.assertEqual(report["human_interventions"]["deployments"]["observed_total"], 2)
        self.assertEqual(report["human_interventions"]["incidents"]["observed_total"], 0)
        self.assertEqual(report["autonomous_resolution"]["yes"], 1)
        self.assertEqual(report["autonomous_resolution"]["unknown_attribution"], 1)
        self.assertEqual(report["autonomous_resolution"]["not_restored_at_window_end"], 1)
        self.assertIn("Software Factory metrics", metrics.render_markdown(report))

    def test_release_artifacts_are_minimum_evidence(self):
        def event(event_name, at, attempt=1, pages_sha=None):
            return {
                "event": event_name,
                "at": at,
                "run_id": "1234",
                "run_attempt": 2,
                "attempt": attempt,
                "pages_sha": pages_sha,
            }

        with TemporaryDirectory() as folder:
            artifact = Path(folder) / "release.ndjson"
            sample = [
                {**event("published", utc(2), pages_sha="a" * 40), "run_id": "1230"},
                {**event("production_verified", utc(2, 1)), "run_id": "1230"},
                event("detected", utc(2, 1)),
                event("published", utc(2, 2), attempt=2, pages_sha="b" * 40),
                event("recovered", utc(2, 3), 2),
            ]
            artifact.write_text("\n".join(map(json.dumps, sample)), encoding="utf-8")
            unverified = Path(folder) / "not-verified.ndjson"
            unverified.write_text(
                json.dumps({**event("published", utc(2), pages_sha="c" * 40), "run_id": "1235"}),
                encoding="utf-8",
            )
            source = {
                "window_start": utc(1),
                "window_end": utc(5),
                "incidents": [
                    {"id": "pages-run-1234-2", "human_interventions": 0},
                ],
                "deployments": [
                    {"id": "pages-" + "a" * 40, "requested_at": utc(1)},
                ],
            }
            report = metrics.calculate(metrics.import_release_events(source, [artifact, artifact, unverified]))
            self.assertEqual(report["deployment_frequency"]["observed_deployments"], 2)
            self.assertEqual(report["deployment_frequency"]["observed_rollback_deployments"], 1)
            self.assertEqual(report["lead_time"]["p50_seconds"], 90000)
            self.assertEqual(report["detection_time"]["unknown"], 1)
            self.assertEqual(report["recovery_time"]["p50_seconds"], 7200)
            self.assertEqual(report["autonomous_resolution"]["unknown_attribution"], 1)

    def test_invalid_esp_when_attribution_conflicts(self):
        window = {"window_start": utc(1), "window_end": utc(10)}
        data = {
            **window,
            "incidents": [
                {"id": "bad", "restored_at": utc(2), "human_interventions": 1, "autonomous": True},
            ],
        }
        with self.assertRaisesRegex(ValueError, "zero human interventions"):
            metrics.calculate(data)
        bad = {"id": "d", "kind": "change", "deployed_at": utc(1)}
        with self.assertRaisesRegex(ValueError, "unique"):
            metrics.calculate({**window, "deployments": [bad, bad]})
        with self.assertRaisesRegex(ValueError, "timestamps are out of order"):
            metrics.calculate({**window, "deployments": [{**bad, "requested_at": utc(2)}]})
        with self.assertRaisesRegex(ValueError, "timezone is required"):
            metrics.calculate({**window, "window_start": "2026-12-01T00:00:00"})


if __name__ == "__main__":
    unittest.main()
