import hashlib
from decimal import Decimal

import pytest
from boto3.dynamodb.types import TypeSerializer

from conftest import FUNCTIONS, SHARED_LAYER, create_table, load_handler

MARKER = "draft-version-writer failed on "
_serialize = TypeSerializer().serialize


@pytest.fixture
def writer(aws, monkeypatch):
    monkeypatch.setenv("DRAFT_VERSION_TABLE_NAME", "draft-versions")
    table = create_table("draft-versions", "draft_key", "rev", range_type="N")
    module = load_handler(FUNCTIONS / "draft-version-writer" / "lambda_function.py", "draft_version_writer", [SHARED_LAYER])
    module.test_table = table
    return module


def image(**fields):
    return {k: _serialize(v) for k, v in fields.items()}


def record(event_id, sequence_number, event_name="MODIFY", old=None, new=None, at=None):
    stream = {"SequenceNumber": sequence_number}
    if at is not None:
        stream["ApproximateCreationDateTime"] = Decimal(at)
    if old is not None:
        stream["OldImage"] = image(**old)
    if new is not None:
        stream["NewImage"] = image(**new)
    return {"eventID": event_id, "eventName": event_name, "dynamodb": stream}


def versions(writer, key="user-1#s1"):
    return writer.test_table.query(
        KeyConditionExpression="draft_key = :k", ExpressionAttributeValues={":k": key}
    )["Items"]


def test_a_new_draft_gets_an_initial_snapshot(writer):
    new = {"user_id": "user-1", "session_id": "s1", "rev": 1, "title": "Bridge", "sections": {}}

    result = writer.lambda_handler({"Records": [record("e-1", "100", "INSERT", new=new)]}, None)

    assert result == {"batchItemFailures": []}
    [row] = versions(writer)
    assert row["rev"] == Decimal(1)
    assert row["source"] == "initial"


def test_an_ai_write_is_snapshotted_with_the_sections_it_changed(writer):
    old = {"user_id": "user-1", "session_id": "s1", "rev": 1, "sections": {"Summary": ""}}
    new = {**old, "rev": 2, "sections": {"Summary": "We will repair the bridge."}, "last_write_source": "ai_generated"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    [row] = versions(writer)
    assert (row["source"], row["changed_sections"], row["total_word_count"]) == ("ai_generated", ["Summary"], Decimal(5))


def test_a_status_only_change_is_not_a_version(writer):
    old = {"user_id": "user-1", "session_id": "s1", "rev": 1, "status": "questionnaire", "sections": {}}
    new = {**old, "status": "editing_sections"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    assert versions(writer) == []


def edit(rev, text, source="autosave", **extra):
    old = {"user_id": "user-1", "session_id": "s1", "rev": rev - 1, "sections": {"summary": f"before {rev}"}}
    new = {**old, "rev": rev, "sections": {"summary": text}, "last_write_source": source, **extra}
    return old, new


def test_a_failure_holds_back_only_later_records_of_the_same_draft(writer, monkeypatch, capsys):
    real = writer.process

    def process(rec, info=None):
        if rec["eventID"] == "e-2":
            raise RuntimeError("item too large")
        return real(rec, info)

    monkeypatch.setattr(writer, "process", process)

    def other_edit(rev, text):
        old = {"user_id": "user-2", "session_id": "s9", "rev": rev - 1, "sections": {"summary": "before"}}
        return old, {**old, "rev": rev, "sections": {"summary": text}, "last_write_source": "autosave"}

    records = []
    for event_id, sequence, (old, new) in (
        ("e-1", "100", edit(2, "text 1")),
        ("e-2", "200", edit(3, "text 2")),
        ("e-3", "300", other_edit(5, "other draft")),
        ("e-4", "400", edit(4, "text 3")),
    ):
        records.append(record(event_id, sequence, old=old, new=new))

    result = writer.lambda_handler({"Records": records}, None)

    assert result == {"batchItemFailures": [{"itemIdentifier": "200"}, {"itemIdentifier": "400"}]}
    assert [int(row["rev"]) for row in versions(writer)] == [2]
    assert [int(row["rev"]) for row in versions(writer, "user-2#s9")] == [5]
    out = capsys.readouterr().out
    assert "deferred=1" in out
    assert "e-4" not in out


def test_a_failure_reports_it_and_every_later_record_of_that_draft(writer, monkeypatch, capsys):
    real = writer.process

    def process(rec, info=None):
        if rec["eventID"] == "e-2":
            raise RuntimeError("DynamoDB unavailable")
        return real(rec, info)

    monkeypatch.setattr(writer, "process", process)
    records = []
    for n in (1, 2, 3):
        old, new = edit(n + 1, f"text {n}")
        records.append(record(f"e-{n}", f"{n}00", old=old, new=new))

    result = writer.lambda_handler({"Records": records}, None)

    assert result == {"batchItemFailures": [{"itemIdentifier": "200"}, {"itemIdentifier": "300"}]}
    assert [int(row["rev"]) for row in versions(writer)] == [2]
    out = capsys.readouterr().out
    assert f"{MARKER}e-2: DynamoDB unavailable" in out
    assert "e-3" not in out


def test_a_real_dynamodb_failure_logs_the_alarm_marker(writer, capsys):
    writer.test_table.delete()
    new = {"user_id": "user-1", "session_id": "s1", "rev": 1, "sections": {}}

    result = writer.lambda_handler({"Records": [record("e-9", "900", "INSERT", new=new)]}, None)

    assert result == {"batchItemFailures": [{"itemIdentifier": "900"}]}
    assert capsys.readouterr().out.startswith(f"{MARKER}e-9: ")


ORDER = [{"id": "summary", "name": "Summary"}, {"id": "budget", "name": "Budget"}]


def test_converting_a_row_from_section_names_to_ids_is_not_a_new_version(writer):
    old = {"user_id": "user-1", "session_id": "s1", "rev": 4, "sections": {"Summary": "Text", "Budget": ""}}
    new = {**old, "rev": 5, "sections": {"summary": "Text", "budget": ""}, "section_order": ORDER, "last_write_source": "manual"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    assert versions(writer) == []


def test_changes_across_the_conversion_are_reported_by_section_id(writer):
    old = {"user_id": "user-1", "session_id": "s1", "rev": 4, "sections": {"Summary": "Text"}}
    new = {**old, "rev": 5, "sections": {"summary": "Text", "budget": "New money"}, "section_order": ORDER, "last_write_source": "autosave"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    [row] = versions(writer)
    assert row["changed_sections"] == ["budget"]
    assert row["section_word_counts"] == {"summary": Decimal(1), "budget": Decimal(2)}


def test_pruning_reads_every_page_of_versions(writer, monkeypatch):
    rows = [{"rev": Decimal(rev)} for rev in range(60, 0, -1)]
    pages = [rows[:20], rows[20:40], rows[40:]]
    calls = []
    deleted = []

    def query(**kwargs):
        calls.append(kwargs)
        page = pages[len(calls) - 1]
        out = {"Items": page}
        if len(calls) < len(pages):
            out["LastEvaluatedKey"] = {"draft_key": "user-1#s1", "rev": page[-1]["rev"]}
        return out

    monkeypatch.setattr(writer.table, "query", query)
    monkeypatch.setattr(writer.table, "delete_item", lambda **kw: deleted.append(int(kw["Key"]["rev"])))

    writer._prune("user-1#s1")

    assert len(calls) == 3
    assert calls[2]["ExclusiveStartKey"]["rev"] == Decimal(21)
    assert deleted == list(range(10, 0, -1))


def put_row(writer, rev, source, **extra):
    from shared import draft_versions as dv

    item = dv.build_version_item("user-1", "s1", rev, {"sections": {"summary": "kept"}}, "2026-10-01T00:00:00+00:00",
                                 source=source, ttl=extra.pop("ttl", None), label=extra.pop("label", None))
    writer.test_table.put_item(Item={**item, **extra})


def row(writer, rev):
    return writer.test_table.get_item(Key={"draft_key": "user-1#s1", "rev": rev}).get("Item")


def short_hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def test_a_row_carries_a_hash_of_each_sections_stored_text(writer):
    old = {"user_id": "user-1", "session_id": "s1", "rev": 1, "sections": {"summary": "", "budget": ""}}
    new = {**old, "rev": 2, "sections": {"summary": "Café ✓", "budget": ""}, "last_write_source": "manual"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    assert row(writer, 2)["section_hashes"] == {"summary": short_hash("Café ✓"), "budget": short_hash("")}


def test_a_restores_row_records_the_version_it_came_from_and_later_writes_do_not(writer):
    old, new = edit(5, "restored text", "restore", last_restored_from=2)
    old2, new2 = edit(6, "AI text", "ai_generated", last_restored_from=2)

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new), record("e-2", "200", old=old2, new=new2)]}, None)

    assert row(writer, 5)["restored_from"] == Decimal(2)
    assert "restored_from" not in row(writer, 6)


def autosaves(count, gap):
    return [
        record(f"e-{n}", f"{n + 1}00", old=edit(n + 2, "")[0], new=edit(n + 2, f"typed {n}")[1], at=1_800_000_000 + n * gap)
        for n in range(count)
    ]


def test_steady_typing_leaves_a_row_per_fixed_episode(writer):
    # 12 saves 4 minutes apart against a 5-minute episode: each episode holds two saves.
    writer.lambda_handler({"Records": autosaves(12, 240)}, None)

    rows = sorted(versions(writer), key=lambda r: r["rev"])
    assert [int(r["rev"]) for r in rows] == [3, 5, 7, 9, 11, 13]
    assert len({r["episode_started_at"] for r in rows}) == 6


def test_quick_autosaves_collapse_into_one_row_that_keeps_its_episode_start(writer):
    writer.lambda_handler({"Records": autosaves(3, 60)}, None)

    [only] = versions(writer)
    assert int(only["rev"]) == 4
    assert only["episode_started_at"] < only["created_at"]


def test_ai_regenerated_writes_collapse_like_ai_generated(writer):
    first = edit(2, "rewrite one", "ai_regenerated")
    old, new = edit(3, "rewrite two", "ai_regenerated")
    old["sections"], new["sections"] = {"summary": "rewrite one", "budget": ""}, {"summary": "rewrite one", "budget": "money"}

    writer.lambda_handler({"Records": [
        record("e-1", "100", old=first[0], new=first[1], at=1_800_000_000),
        record("e-2", "200", old=old, new=new, at=1_800_000_030),
    ]}, None)

    [only] = versions(writer)
    assert (int(only["rev"]), only["source"], only["changed_sections"]) == (3, "ai_regenerated", ["budget", "summary"])


def test_a_slot_held_by_a_manual_snapshot_takes_the_streams_attribution(writer, capsys):
    put_row(writer, 2, "manual_snapshot", ttl=1_900_000_000)
    put_row(writer, 3, "manual_snapshot", label="Before AI")
    old, new = edit(2, "AI text", "ai_generated")
    old3, new3 = edit(3, "More AI", "ai_generated")

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new, at=1_800_000_000),
                                       record("e-2", "200", old=old3, new=new3, at=1_800_100_000)]}, None)

    unlabeled, labeled = row(writer, 2), row(writer, 3)
    assert (unlabeled["source"], unlabeled["changed_sections"], unlabeled["ttl"]) == ("ai_generated", ["summary"], Decimal(1_900_000_000))
    assert unlabeled["section_hashes"] == {"summary": short_hash("AI text")}
    assert (labeled["source"], labeled["label"], "ttl" in labeled) == ("ai_generated", "Before AI", False)
    assert "decision=merged_into_snapshot" in capsys.readouterr().out


def test_a_slot_held_by_a_pre_restore_row_takes_the_restores_origin(writer):
    put_row(writer, 4, "pre_restore", ttl=1_900_000_000)
    old, new = edit(4, "restored", "restore", last_restored_from=1)

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new)]}, None)

    merged = row(writer, 4)
    assert (merged["source"], merged["restored_from"]) == ("restore", Decimal(1))


def test_a_redelivered_record_leaves_the_row_alone(writer, capsys):
    old, new = edit(2, "text")
    rec = record("e-1", "100", old=old, new=new)

    writer.lambda_handler({"Records": [rec]}, None)
    writer.lambda_handler({"Records": [rec]}, None)

    assert len(versions(writer)) == 1
    assert "decision=duplicate" in capsys.readouterr().out


def test_an_autosave_does_not_collapse_into_a_users_snapshot(writer):
    put_row(writer, 2, "manual_snapshot", ttl=1_900_000_000)
    first = edit(2, "typed")
    second = edit(3, "typed more")

    writer.lambda_handler({"Records": [record("e-1", "100", old=first[0], new=first[1], at=1_800_000_000),
                                       record("e-2", "200", old=second[0], new=second[1], at=1_800_000_030)]}, None)

    assert sorted(int(r["rev"]) for r in versions(writer)) == [2, 3]


def test_a_row_labelled_after_it_was_read_is_not_collapsed(writer, monkeypatch):
    put_row(writer, 2, "autosave", label="Keep me")
    stale = {"rev": Decimal(2), "source": "autosave", "changed_sections": ["summary"],
             "created_at": "2026-10-01T00:00:00+00:00", "episode_started_at": "2026-10-01T00:00:00+00:00"}
    monkeypatch.setattr(writer, "_newest_version", lambda key: stale)
    old, new = edit(3, "later")

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new, at=1_790_000_000)]}, None)

    assert row(writer, 2)["label"] == "Keep me"
    assert row(writer, 3) is not None


def test_pruning_keeps_a_row_labelled_after_it_was_read(writer, monkeypatch):
    for rev in range(1, 52):
        put_row(writer, rev, "autosave", label="Named" if rev == 1 else None)
    monkeypatch.setattr(writer, "_version_revs", lambda key: [{"rev": Decimal(r)} for r in range(51, 0, -1)])

    writer._prune("user-1#s1")

    assert row(writer, 1)["label"] == "Named"


def test_the_newest_row_is_read_consistently(writer, monkeypatch):
    seen = []
    real = writer.table.query
    monkeypatch.setattr(writer.table, "query", lambda **kw: seen.append(kw) or real(**kw))

    writer._newest_version("user-1#s1")

    assert seen[0]["ConsistentRead"] is True


def test_deleting_a_draft_drops_rows_written_from_records_still_in_flight(writer, capsys):
    put_row(writer, 1, "initial", label="Named")
    old, new = edit(2, "last words")
    writer.test_table.put_item(Item={"draft_key": "user-2#s1", "rev": 1})

    result = writer.lambda_handler({"Records": [
        record("e-1", "100", old=old, new=new),
        record("e-2", "200", "REMOVE", old=new),
    ]}, None)

    assert result == {"batchItemFailures": []}
    assert [i["draft_key"] for i in writer.test_table.scan()["Items"]] == ["user-2#s1"]
    assert "decision=skipped_deleted" in capsys.readouterr().out


def test_each_record_logs_its_decision_without_any_section_text(writer, capsys):
    old, new = edit(2, "Confidential budget narrative")
    status_only = {**new, "status": "reviewing"}

    writer.lambda_handler({"Records": [record("e-1", "100", old=old, new=new), record("e-2", "200", old=new, new=status_only)]}, None)

    lines = capsys.readouterr().out.strip().splitlines()
    assert lines == [
        "draft-version-writer decision=written event=e-1 rev=2 source=autosave changed=1",
        "draft-version-writer decision=skipped_no_change event=e-2 rev=2 source=autosave changed=0",
    ]


def test_a_draft_with_an_ai_swap_slot_is_snapshotted_from_lambdas_base64_stream_image(writer):
    import base64
    import gzip

    old = {"user_id": "user-1", "session_id": "s1", "rev": 3, "sections": {"need": "AI need"}}
    new = {**old, "rev": 4, "sections": {"need": "AI need, edited"}, "last_write_source": "manual"}
    rec = record("e-1", "100", old=old, new=new)
    slot = {"M": {"need": {"M": {
        "other_gz": {"B": base64.b64encode(gzip.compress(b"My need")).decode()},
        "current_hash": {"S": "abc"},
        "showing": {"S": "ai"},
    }}}}
    rec["dynamodb"]["OldImage"]["ai_swap"] = slot
    rec["dynamodb"]["NewImage"]["ai_swap"] = slot

    result = writer.lambda_handler({"Records": [rec]}, None)

    assert result == {"batchItemFailures": []}
    [row] = versions(writer)
    assert row["rev"] == Decimal(4)
