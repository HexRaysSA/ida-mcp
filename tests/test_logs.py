import json
import tempfile
import unittest
import zipfile
from contextlib import contextmanager
from pathlib import Path

import pytest

from ida_mcp import dashboard, opencode
from ida_mcp.logs import (
    ARCHIVE_FORMAT,
    ARCHIVE_SCHEMA,
    TOC_NAME,
    LogArchiveError,
    create_log_archive,
    open_log_archive,
)


def _write_jsonl(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join(json.dumps(record) + "\n" for record in records),
        encoding="utf-8",
    )


def _semantic_records(session_id: str, agent_path: Path | None = None) -> list[dict]:
    session = {"pi_session_path": str(agent_path)} if agent_path is not None else {}
    return [
        {
            "schema": 1,
            "ts": "2026-01-01T00:00:00+00:00",
            "event": "mcp_started",
            "mcp_server_id": session_id,
            "pid": 999999,
            "agent": "pi",
            "session": session,
        },
        {
            "schema": 1,
            "ts": "2026-01-01T00:00:01+00:00",
            "event": "tool_call",
            "mcp_server_id": session_id,
            "pid": 999999,
            "tool": "reference",
            "session": session,
        },
    ]


def _lifecycle_records(session_id: str, agent_path: Path | None = None) -> list[dict]:
    """A client that connected and disconnected without calling a tool."""
    session = {"pi_session_path": str(agent_path)} if agent_path is not None else {}
    return [
        {
            "schema": 1,
            "ts": "2026-01-01T00:00:00+00:00",
            "event": "mcp_started",
            "mcp_server_id": session_id,
            "pid": 999999,
            "agent": "pi",
            "session": session,
        },
        {
            "schema": 1,
            "ts": "2026-01-01T00:00:01+00:00",
            "event": "mcp_stopped",
            "mcp_server_id": session_id,
            "pid": 999999,
            "session": session,
        },
    ]


def _pi_records() -> list[dict]:
    return [
        {
            "type": "session",
            "version": 3,
            "id": "agent-session",
            "timestamp": "2026-01-01T00:00:00Z",
        },
        {
            "type": "message",
            "id": "message",
            "parentId": None,
            "timestamp": "2026-01-01T00:00:00.5Z",
            "message": {
                "role": "assistant",
                "model": "gpt-5.6",
                "content": [{"type": "text", "text": "archived answer"}],
            },
        },
    ]


@contextmanager
def _dashboard_archive(view):
    original = (
        dashboard.SESSIONS_DIRS,
        dashboard.ARCHIVE_PATH,
        dashboard.ARCHIVE_PATH_MAP,
        dashboard.ARCHIVE_SESSION_AGENT_PATHS,
        dashboard.ARCHIVE_SOURCE_PATHS,
    )
    dashboard.SESSIONS_DIRS = [view.sessions_dir]
    dashboard.ARCHIVE_PATH = view.archive_path
    dashboard.ARCHIVE_PATH_MAP = view.path_map
    dashboard.ARCHIVE_SESSION_AGENT_PATHS = view.session_agent_paths
    dashboard.ARCHIVE_SOURCE_PATHS = view.source_paths
    dashboard._AGENT_ITEMS_CACHE.clear()
    try:
        yield
    finally:
        (
            dashboard.SESSIONS_DIRS,
            dashboard.ARCHIVE_PATH,
            dashboard.ARCHIVE_PATH_MAP,
            dashboard.ARCHIVE_SESSION_AGENT_PATHS,
            dashboard.ARCHIVE_SOURCE_PATHS,
        ) = original
        dashboard._AGENT_ITEMS_CACHE.clear()


@pytest.mark.parametrize("agent", ["codex", "future_agent", None, "", 42])
@pytest.mark.parametrize("has_startup", [True, False])
def test_consumers_follow_only_configured_agent(
    tmp_path, monkeypatch, agent, has_startup
):
    paths = {
        kind: tmp_path / "agents" / f"{kind}.jsonl"
        for kind in ("codex", "future_agent", "other_agent")
    }
    for path in paths.values():
        _write_jsonl(path, _pi_records())
    linked = {f"{kind}_session_path": str(path) for kind, path in paths.items()}
    linked["agent"] = "other_agent"  # Metadata labels do not select the agent.
    records = _semantic_records("generic")
    records[0]["agent"] = agent
    records[1]["agent"] = "other_agent"  # Use the startup label, not later labels.
    for record in records:
        record["session"] = linked
    if not has_startup:
        records = records[1:]
    session = tmp_path / "sessions" / "semantic.jsonl"
    _write_jsonl(session, records)
    expected = {agent: str(paths[agent])} if has_startup and agent in paths else {}

    monkeypatch.setattr(dashboard, "SESSIONS_DIRS", [session.parent])
    summary = dashboard._scan_sessions()[0]
    assert summary.agent_sessions == expected
    assert summary.agent_session_refs == set(expected.items())
    for kind, path in paths.items():
        if kind not in expected:
            assert dashboard.render_agent_session(str(path)) is None

    output = tmp_path / "generic.zip"
    result = create_log_archive(output, [session])
    assert result.agent_session_count == len(expected)
    assert result.missing_agent_sessions == ()
    with zipfile.ZipFile(output) as archive:
        toc = json.loads(archive.read(TOC_NAME))
        references = toc["sessions"][0]["agent_sessions"]
        assert {ref["kind"]: ref["recorded_path"] for ref in references} == expected
        for kind, path in paths.items():
            assert (str(path) in toc["path_map"]) == (kind in expected)
        assert sum(
            name.startswith("agent-sessions/") for name in archive.namelist()
        ) == len(expected)

    with open_log_archive(output) as view, _dashboard_archive(view):
        summary = dashboard._scan_sessions()[0]
        assert set(summary.agent_sessions) == set(expected)


def test_opencode_session_export_and_offline_dashboard(tmp_path, monkeypatch):
    session = tmp_path / "sessions" / "semantic.jsonl"
    records = _semantic_records("test")
    records[0]["agent"] = "opencode"
    records[1]["session"] = {"ai.opencode/sessionID": "ses_test"}
    _write_jsonl(session, records)
    monkeypatch.setattr(dashboard, "SESSIONS_DIRS", [session.parent])
    key = "opencode:ses_test"
    data = {
        "info": {"id": "ses_test", "title": "Test"},
        "messages": [
            {"type": "user", "text": "Test transcript", "time": {"created": 1234}}
        ],
    }
    monkeypatch.setattr(
        opencode, "export_session", lambda ref: data if ref == key else None
    )
    page = dashboard.render_agent_session(key)
    assert page is not None and "Test transcript" in page
    output = tmp_path / "logs.zip"
    assert (
        create_log_archive(
            output, [session], logs_dir=tmp_path / "logs"
        ).agent_session_count
        == 1
    )
    with open_log_archive(output) as view, _dashboard_archive(view):
        monkeypatch.setattr(
            opencode, "export_session", lambda ref: pytest.fail("live export from ZIP")
        )
        page = dashboard.render_agent_session(key)
        assert page is not None and "Test transcript" in page
    monkeypatch.setattr(opencode, "export_session", lambda ref: None)
    page = dashboard.render_agent_session(key)
    assert page is not None and "unavailable" in page
    result = create_log_archive(
        output, [session], logs_dir=tmp_path / "logs", overwrite=True
    )
    assert result.session_count == 1
    assert result.missing_agent_sessions[0].recorded_path == key


class LogArchiveTests(unittest.TestCase):
    def test_archive_contains_toc_selected_sessions_and_deduplicated_agent(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            agent = root / "agent" / "pi.jsonl"
            first = root / "sessions" / "first.jsonl"
            second = root / "sessions" / "second.jsonl"
            _write_jsonl(agent, _pi_records())
            _write_jsonl(first, _semantic_records("first", agent))
            _write_jsonl(second, _semantic_records("second", agent))

            output = root / "selected.zip"
            result = create_log_archive(output, [second, first])

            self.assertEqual(result.session_count, 2)
            self.assertEqual(result.agent_session_count, 1)
            self.assertEqual(result.missing_agent_sessions, ())
            with zipfile.ZipFile(output) as archive:
                toc = json.loads(archive.read(TOC_NAME))
                self.assertEqual(toc["format"], ARCHIVE_FORMAT)
                self.assertEqual(toc["schema"], ARCHIVE_SCHEMA)
                self.assertEqual(len(toc["sessions"]), 2)
                self.assertEqual(
                    len(
                        [
                            entry
                            for entry in toc["files"]
                            if entry["kind"] == "agent_session"
                        ]
                    ),
                    1,
                )
                self.assertIn(str(first.resolve()), toc["path_map"])
                self.assertIn(str(agent.resolve()), toc["path_map"])
                for entry in toc["files"]:
                    self.assertIn(entry["archive_path"], archive.namelist())
                    self.assertEqual(len(entry["sha256"]), 64)

    def test_archive_collects_delegated_siblings_without_mcp_calls(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            parent = root / "agents" / "run.jsonl"
            successful_child = root / "agents" / "run" / "Successful.jsonl"
            blocked_child = root / "agents" / "run" / "Blocked.jsonl"
            session = root / "sessions" / "semantic.jsonl"
            _write_jsonl(parent, _pi_records())
            _write_jsonl(successful_child, _pi_records())
            _write_jsonl(blocked_child, _pi_records())
            records = _semantic_records("delegated")
            records[0]["agent"] = "omp"
            for record in records:
                record["session"] = {"omp_session_path": str(parent)}
            _write_jsonl(session, records)

            output = root / "delegated.zip"
            result = create_log_archive(output, [session])

            self.assertEqual(result.agent_session_count, 3)
            with zipfile.ZipFile(output) as archive:
                toc = json.loads(archive.read(TOC_NAME))
                references = toc["sessions"][0]["agent_sessions"]
                self.assertEqual(
                    {reference["source_path"] for reference in references},
                    {
                        str(parent.resolve()),
                        str(successful_child.resolve()),
                        str(blocked_child.resolve()),
                    },
                )

    def test_operational_logs_are_included_without_toc_entries(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = root / "sessions" / "semantic.jsonl"
            logs = root / "logs"
            _write_jsonl(session, _semantic_records("with-logs"))
            (logs / "worker.log").parent.mkdir(parents=True)
            (logs / "worker.log").write_bytes(b"worker output\n")
            (logs / "legacy" / "bridge.log").parent.mkdir(parents=True)
            (logs / "legacy" / "bridge.log").write_bytes(b"bridge output\n")

            output = root / "logs.zip"
            result = create_log_archive(output, [session], logs_dir=logs)

            self.assertEqual(result.operational_log_count, 2)
            with zipfile.ZipFile(output) as archive:
                toc = json.loads(archive.read(TOC_NAME))
                self.assertEqual(archive.read("logs/worker.log"), b"worker output\n")
                self.assertEqual(
                    archive.read("logs/legacy/bridge.log"), b"bridge output\n"
                )
                self.assertNotIn(
                    "logs/worker.log",
                    [entry["archive_path"] for entry in toc["files"]],
                )

    def test_default_collection_and_explicit_selection(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sessions = root / "sessions"
            first = sessions / "first.jsonl"
            second = sessions / "second.jsonl"
            _write_jsonl(first, _semantic_records("first"))
            _write_jsonl(second, _semantic_records("second"))
            _write_jsonl(sessions / "not-a-session.jsonl", [{"type": "session"}])

            all_result = create_log_archive(root / "all.zip", sessions_dir=sessions)
            selected_result = create_log_archive(root / "one.zip", [second])

            self.assertEqual(all_result.session_count, 2)
            self.assertEqual(selected_result.session_count, 1)
            with zipfile.ZipFile(root / "one.zip") as archive:
                toc = json.loads(archive.read(TOC_NAME))
                self.assertEqual(
                    toc["sessions"][0]["source_path"], str(second.resolve())
                )

    def test_collection_skips_lifecycle_only_sessions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sessions = root / "sessions"
            active = sessions / "active.jsonl"
            _write_jsonl(active, _semantic_records("active"))
            _write_jsonl(sessions / "lifecycle.jsonl", _lifecycle_records("lifecycle"))

            result = create_log_archive(root / "all.zip", sessions_dir=sessions)

            self.assertEqual(result.session_count, 1)
            with zipfile.ZipFile(root / "all.zip") as archive:
                toc = json.loads(archive.read(TOC_NAME))
                self.assertEqual(
                    [entry["source_path"] for entry in toc["sessions"]],
                    [str(active.resolve())],
                )

    def test_collection_keeps_a_lifecycle_session_linking_a_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sessions = root / "sessions"
            agent_path = root / "agent" / "session.jsonl"
            _write_jsonl(agent_path, _pi_records())
            _write_jsonl(
                sessions / "lifecycle.jsonl",
                _lifecycle_records("lifecycle", agent_path),
            )

            result = create_log_archive(root / "all.zip", sessions_dir=sessions)

            self.assertEqual(result.session_count, 1)
            self.assertEqual(result.agent_session_count, 1)

    def test_an_explicitly_named_lifecycle_session_is_archived(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sessions = root / "sessions"
            lifecycle = sessions / "lifecycle.jsonl"
            _write_jsonl(lifecycle, _lifecycle_records("lifecycle"))

            result = create_log_archive(root / "one.zip", [lifecycle])

            self.assertEqual(result.session_count, 1)

    def test_collecting_only_lifecycle_sessions_reports_no_activity(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sessions = root / "sessions"
            _write_jsonl(sessions / "lifecycle.jsonl", _lifecycle_records("lifecycle"))

            with self.assertRaises(LogArchiveError) as caught:
                create_log_archive(root / "all.zip", sessions_dir=sessions)

            self.assertIn("analysis activity", str(caught.exception))

    def test_missing_link_is_recorded_and_reported(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            missing = root / "missing-pi.jsonl"
            session = root / "session.jsonl"
            _write_jsonl(session, _semantic_records("missing", missing))

            output = root / "missing.zip"
            result = create_log_archive(output, [session])

            self.assertEqual(len(result.missing_agent_sessions), 1)
            with zipfile.ZipFile(output) as archive:
                toc = json.loads(archive.read(TOC_NAME))
            reference = toc["sessions"][0]["agent_sessions"][0]
            self.assertEqual(reference["recorded_path"], str(missing))
            self.assertIsNone(reference["source_path"])
            self.assertIsNone(reference["archive_path"])

    def test_dashboard_reads_agent_from_archive_after_sources_are_removed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            agent = root / "pi.jsonl"
            session = root / "semantic.jsonl"
            _write_jsonl(agent, _pi_records())
            _write_jsonl(session, _semantic_records("portable", agent))
            output = root / "logs.zip"
            create_log_archive(output, [session])
            agent.unlink()
            session.unlink()

            with open_log_archive(output) as view, _dashboard_archive(view):
                summaries = dashboard._scan_sessions()
                self.assertEqual(
                    [summary.session_id for summary in summaries], ["portable"]
                )
                logical_agent_path = next(
                    path
                    for _kind, path in dashboard._summary_agent_sessions(summaries[0])
                )
                self.assertEqual(logical_agent_path, str(agent.resolve()))
                index = dashboard.render_index()
                agent_page = dashboard.render_agent_session(logical_agent_path)
                session_page = dashboard.render_session(
                    dashboard._session_route_name(summaries[0].path)
                )

            self.assertIn("gpt-5.6", index)
            self.assertIsNotNone(agent_page)
            self.assertIn("archived answer", agent_page or "")
            self.assertIsNotNone(session_page)
            self.assertIn(str(session.resolve()), session_page or "")

    def test_archive_does_not_read_an_unbundled_receiver_path(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            agent = root / "not-yet-present.jsonl"
            session = root / "semantic.jsonl"
            _write_jsonl(session, _semantic_records("unbundled", agent))
            output = root / "logs.zip"
            create_log_archive(output, [session])

            # This path exists on the dashboard machine, but it did not exist
            # when the archive was created and therefore is not in its TOC.
            _write_jsonl(agent, _pi_records())
            with open_log_archive(output) as view, _dashboard_archive(view):
                summary = dashboard._scan_sessions()[0]
                logical_agent_path = next(
                    path for _kind, path in dashboard._summary_agent_sessions(summary)
                )
                items, _meta, kind, _totals = dashboard._load_agent_items(
                    logical_agent_path
                )

            self.assertEqual(items, [])
            self.assertEqual(kind, "unknown")

    def test_open_rejects_an_archive_without_the_toc(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "bad.zip"
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("session.jsonl", "{}\n")

            with (
                self.assertRaisesRegex(LogArchiveError, TOC_NAME),
                open_log_archive(output),
            ):
                pass


if __name__ == "__main__":
    unittest.main()
