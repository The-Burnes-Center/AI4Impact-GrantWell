import json
from decimal import Decimal

import pytest
from botocore.exceptions import ClientError

from conftest import FUNCTIONS, SHARED_LAYER, create_table, http_event, load_handler

ORDER = [{"id": "summary", "name": "Summary"}, {"id": "budget", "name": "Budget"}]


@pytest.fixture
def drafts(aws, monkeypatch):
    monkeypatch.setenv("DRAFT_TABLE_NAME", "drafts")
    monkeypatch.setenv("DRAFT_VERSION_TABLE_NAME", "draft-versions")
    table = create_table("drafts", "user_id", "session_id", indexes=[("LastModifiedIndex", "user_id", "last_modified")])
    versions = create_table("draft-versions", "draft_key", "rev", range_type="N")
    module = load_handler(FUNCTIONS / "draft-editor" / "lambda_function.py", "draft_editor", [SHARED_LAYER])
    module.test_table, module.test_versions = table, versions
    return module


def call(drafts, body, sub="user-1"):
    res = drafts.lambda_handler(http_event(body, sub=sub, **{"custom:state": "MA"}), None)
    return res["statusCode"], json.loads(res["body"]) if isinstance(res.get("body"), str) else res.get("body")


def create(drafts, sub="user-1", session_id="d1"):
    status, body = call(drafts, {"operation": "add_draft", "session_id": session_id, "title": " Bridge ", "document_identifier": "Grant A"}, sub)
    assert status == 200
    return body


def test_a_new_draft_starts_at_rev_1_on_project_basics(drafts):
    body = create(drafts)

    assert (body["rev"], body["status"], body["title"]) == (1, "project_basics", "Bridge")


def test_a_new_application_starts_with_no_documents_selected(drafts):
    create(drafts)

    assert stored(drafts)["document_keys"] == []


def test_a_selection_keeps_only_the_callers_own_keys_and_other_saves_leave_it_alone(drafts):
    create(drafts)
    res = drafts.lambda_handler(http_event(
        {"operation": "update_draft", "session_id": "d1", "document_keys": ["alex/documents/a.pdf", "sam/documents/b.pdf", "alex/../sam/c.pdf"]},
        sub="user-1", **{"cognito:username": "alex"},
    ), None)
    assert json.loads(res["body"])["documentKeys"] == ["alex/documents/a.pdf"]

    call(drafts, {"operation": "update_draft", "session_id": "d1", "additional_info": "More."})

    assert stored(drafts)["document_keys"] == ["alex/documents/a.pdf"]


def test_a_save_with_the_current_rev_bumps_it(drafts):
    create(drafts)

    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Text"}, "section_order": ORDER, "expected_rev": 1})

    assert status == 200
    assert (body["rev"], body["sections"], body["sectionOrder"]) == (2, {"summary": "Text"}, ORDER)


def test_a_stale_save_is_a_409_carrying_the_current_draft_and_writes_nothing(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "From tab A"}, "section_order": ORDER, "expected_rev": 1})

    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "From tab B"}, "section_order": ORDER, "expected_rev": 1})

    assert status == 409
    assert body["error"] == "conflict"
    assert body["current"]["sections"] == {"summary": "From tab A"}
    stored = drafts.test_table.get_item(Key={"user_id": "user-1", "session_id": "d1"})["Item"]
    assert (stored["sections"], stored["rev"]) == ({"summary": "From tab A"}, Decimal(2))


def test_another_user_cannot_read_or_overwrite_a_draft(drafts):
    create(drafts, sub="owner")

    status, body = call(drafts, {"operation": "get_draft", "session_id": "d1", "user_id": "owner"}, sub="intruder")
    assert (status, body) == (200, {})

    call(drafts, {"operation": "update_draft", "session_id": "d1", "user_id": "owner", "title": "pwned"}, sub="intruder")
    assert drafts.test_table.get_item(Key={"user_id": "owner", "session_id": "d1"})["Item"]["title"] == "Bridge"


def test_deleting_a_draft_also_deletes_its_version_history(drafts):
    create(drafts)
    for rev in (1, 2, 3):
        drafts.test_versions.put_item(Item={"draft_key": "user-1#d1", "rev": rev})
    drafts.test_versions.put_item(Item={"draft_key": "user-2#d1", "rev": 1})

    status, body = call(drafts, {"operation": "delete_draft", "session_id": "d1"})

    assert (status, body["deleted"]) == (200, True)
    assert drafts.test_table.scan()["Items"] == []
    assert [i["draft_key"] for i in drafts.test_versions.scan()["Items"]] == ["user-2#d1"]


def test_marking_a_step_leaves_rev_alone_so_the_next_save_does_not_conflict(drafts):
    create(drafts)

    status, _ = call(drafts, {"operation": "mark_step_reached", "session_id": "d1", "reached_step": "questionnaire"})
    assert status == 200

    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "title": "Still mine", "expected_rev": 1})
    assert (status, body["reachedSteps"]) == (200, ["questionnaire"])


def test_marking_a_step_on_a_missing_draft_is_404(drafts):
    status, _ = call(drafts, {"operation": "mark_step_reached", "session_id": "nope", "reached_step": "questionnaire"})

    assert status == 404


def test_an_unknown_status_is_rejected_before_any_write(drafts):
    create(drafts)

    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "status": "approved"})

    assert status == 400
    assert body["error"] == "Validation error"


def stored(drafts, session_id="d1", sub="user-1"):
    return drafts.test_table.get_item(Key={"user_id": sub, "session_id": session_id})["Item"]


def put_old_style(drafts, sections, session_id="d1"):
    """A row saved before section ids existed: keyed by name, no section_order."""
    drafts.test_table.put_item(Item={
        "user_id": "user-1", "session_id": session_id, "title": "Old", "document_identifier": "Grant A",
        "sections": sections, "status": "editing_sections", "rev": 5, "last_modified": "2026-01-01T00:00:00+00:00",
    })


def test_a_new_application_is_keyed_by_section_id_from_the_start(drafts):
    create(drafts)

    assert stored(drafts)["section_order"] == []


def test_a_save_without_an_order_maps_section_names_onto_the_ids(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "A"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"Summary": "B", "budget": "C"}})

    assert status == 200
    assert body["sections"] == {"summary": "B", "budget": "C"}
    assert stored(drafts)["section_order"] == ORDER


def test_an_old_application_stays_keyed_by_name_until_a_client_sends_an_order(drafts):
    put_old_style(drafts, {"Summary": "Old"})

    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"Summary": "Edited"}})
    assert "section_order" not in stored(drafts)

    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Edited"}, "section_order": ORDER})
    row = stored(drafts)
    assert (row["sections"], row["section_order"]) == ({"summary": "Edited"}, ORDER)


def test_user_saves_record_when_each_section_changed_and_ai_writes_do_not(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Mine", "budget": ""}, "section_order": ORDER, "last_write_source": "autosave"})
    first = dict(stored(drafts)["section_saved_at"])
    assert set(first) == {"summary", "budget"}

    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Mine", "budget": "AI text"}, "section_order": ORDER, "last_write_source": "ai_generated"})
    assert stored(drafts)["section_saved_at"] == first

    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Mine", "budget": "Edited"}, "section_order": ORDER, "last_write_source": "manual"})
    after = stored(drafts)["section_saved_at"]
    assert after["summary"] == first["summary"]
    assert after["budget"] > first["budget"]


def test_a_save_reports_the_stored_size_against_the_limit(drafts):
    create(drafts)

    _, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "x" * 1000}, "section_order": ORDER})

    assert 1000 < body["itemBytes"] < 2000
    assert body["itemLimitBytes"] == 400 * 1024


def test_an_application_over_the_item_limit_is_a_413_with_a_plain_message(drafts, monkeypatch):
    create(drafts)
    too_large = ClientError(
        {"Error": {"Code": "ValidationException", "Message": "Item size to update has exceeded the maximum allowed size"}},
        "UpdateItem",
    )

    def fail(**_):
        raise too_large

    monkeypatch.setattr(drafts.table, "update_item", fail)
    status, body = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "x"}, "section_order": ORDER})

    assert status == 413
    assert body["error"] == "too_large"
    assert "too large to save" in body["message"]


def version(drafts, rev, content):
    from shared import draft_versions as dv

    drafts.test_versions.put_item(Item=dv.build_version_item("user-1", "d1", rev, content, "2026-10-01T00:00:00+00:00", source="autosave"))


def test_restoring_one_section_from_a_version_saved_before_ids_lands_on_its_id(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now", "budget": "Now budget"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"Summary": "Then", "Budget": "Then budget"}})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "sections_only": ["summary"]})

    assert status == 200
    assert body["restoredSections"] == ["summary"]
    row = stored(drafts)
    assert row["sections"] == {"summary": "Then", "budget": "Now budget"}
    assert row["section_order"] == ORDER


def test_an_older_client_can_still_restore_a_section_by_name(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})

    status, _ = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "sections_only": ["Summary"]})

    assert status == 200
    assert stored(drafts)["sections"]["summary"] == "Then"


def test_a_missing_section_is_named_in_the_refusal(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "sections_only": ["budget"]})

    assert status == 422
    assert '"Budget"' in body["message"]


def test_restoring_a_whole_old_version_converts_it_to_ids(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"title": "Bridge", "sections": {"Summary": "Then", "Gone section": "Kept"}})

    status, _ = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1})

    assert status == 200
    row = stored(drafts)
    assert row["sections"] == {"summary": "Then", "gone-section": "Kept"}
    assert [ref["id"] for ref in row["section_order"]] == ["summary", "budget", "gone-section"]


def test_listing_versions_reads_past_a_short_page(drafts, monkeypatch):
    create(drafts)
    pages = [
        {"Items": [{"rev": 9}], "LastEvaluatedKey": {"draft_key": "user-1#d1", "rev": 9}},
        {"Items": [{"rev": 8}, {"rev": 7}]},
    ]
    seen = []

    def query(**kwargs):
        seen.append(kwargs)
        return pages[len(seen) - 1]

    monkeypatch.setattr(drafts._version_table, "query", query)
    status, body = call(drafts, {"operation": "list_draft_versions", "session_id": "d1", "limit": 3})

    assert status == 200
    assert [v["rev"] for v in body["versions"]] == [9, 8, 7]
    assert [q["Limit"] for q in seen] == [3, 2]
    assert seen[1]["ExclusiveStartKey"] == {"draft_key": "user-1#d1", "rev": 9}


def versions_by_rev(drafts):
    return {int(i["rev"]): i for i in drafts.test_versions.scan()["Items"]}


def test_listing_returns_each_rows_section_hashes_and_restore_origin(drafts):
    from shared import draft_versions as dv

    create(drafts)
    item = dv.build_version_item("user-1", "d1", 4, {"sections": {"summary": "Then"}}, "2026-10-01T00:00:00+00:00",
                                 source="restore", restored_from=2)
    drafts.test_versions.put_item(Item=item)

    _, body = call(drafts, {"operation": "list_draft_versions", "session_id": "d1"})

    [listed] = body["versions"]
    assert listed["section_hashes"] == {"summary": dv.section_hashes({"summary": "Then"})["summary"]}
    assert listed["restored_from"] == 2
    assert "body_gz" not in listed


def test_listing_without_a_limit_keeps_every_labelled_row_past_the_newest_fifty(drafts):
    create(drafts)
    for rev in range(1, 59):
        item = {"draft_key": "user-1#d1", "rev": rev, "created_at": "2026-10-01T00:00:00+00:00"}
        if rev <= 3:
            item["label"] = f"Named {rev}"
        drafts.test_versions.put_item(Item=item)

    _, body = call(drafts, {"operation": "list_draft_versions", "session_id": "d1"})

    revs = [v["rev"] for v in body["versions"]]
    assert revs == list(range(58, 8, -1)) + [3, 2, 1]


def test_listing_without_a_limit_reads_every_page(drafts, monkeypatch):
    create(drafts)
    pages = [
        {"Items": [{"rev": 9}], "LastEvaluatedKey": {"draft_key": "user-1#d1", "rev": 9}},
        {"Items": [{"rev": 2, "label": "Named"}]},
    ]
    seen = []
    monkeypatch.setattr(drafts._version_table, "query", lambda **kw: seen.append(kw) or pages[len(seen) - 1])

    _, body = call(drafts, {"operation": "list_draft_versions", "session_id": "d1"})

    assert [v["rev"] for v in body["versions"]] == [9, 2]
    assert "Limit" not in seen[0]


def test_restoring_saves_the_current_text_first_when_its_row_is_missing(drafts):
    from shared import draft_versions as dv

    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1})

    assert (status, body["rev"], body["restoredFrom"]) == (200, 3, 1)
    saved = versions_by_rev(drafts)[2]
    assert saved["source"] == "pre_restore"
    assert dv.decompress_body(saved["body_gz"])["sections"] == {"summary": "Now"}
    assert saved["section_hashes"] == dv.section_hashes({"summary": "Now"})
    assert saved["ttl"] > 0
    assert stored(drafts)["last_restored_from"] == 1


def test_restoring_leaves_an_existing_row_for_the_current_text_alone(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})
    version(drafts, 2, {"sections": {"summary": "Now"}, "section_order": ORDER})

    call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1})

    assert versions_by_rev(drafts)[2]["source"] == "autosave"


def test_a_restore_against_a_stale_rev_is_a_409_and_writes_nothing(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "expected_rev": 1})

    assert status == 409
    assert (body["error"], body["current"]["sections"]) == ("conflict", {"summary": "Now"})
    assert (stored(drafts)["sections"], stored(drafts)["rev"]) == ({"summary": "Now"}, Decimal(2))
    assert set(versions_by_rev(drafts)) == {1}


def test_a_restore_with_the_current_rev_goes_through(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "expected_rev": 2, "sections_only": ["summary"]})

    assert (status, body["rev"]) == (200, 3)


def test_a_section_saved_while_a_restore_was_in_flight_is_kept(drafts, monkeypatch):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now", "budget": "Old budget"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then", "budget": "Then budget"}, "section_order": ORDER})
    real = drafts.update_draft
    raced = []

    def update_draft(**kwargs):
        if kwargs.get("last_write_source") == "restore" and not raced:
            raced.append(True)
            real(session_id="d1", user_id="user-1", sections={"summary": "Now", "budget": "Saved meanwhile"}, section_order=ORDER)
        return real(**kwargs)

    monkeypatch.setattr(drafts, "update_draft", update_draft)
    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1, "sections_only": ["summary"]})

    assert (status, body["rev"]) == (200, 4)
    assert stored(drafts)["sections"] == {"summary": "Then", "budget": "Saved meanwhile"}


def test_restoring_a_whole_version_keeps_the_current_status(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER, "status": "reviewing"})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER, "status": "generating_draft"})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1})

    assert (status, body["status"], stored(drafts)["status"]) == (200, "reviewing", "reviewing")


def test_the_next_ordinary_save_clears_the_restore_origin(drafts):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    version(drafts, 1, {"sections": {"summary": "Then"}, "section_order": ORDER})
    call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 1})

    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Edited"}, "section_order": ORDER})

    assert "last_restored_from" not in stored(drafts)


def test_saving_a_version_without_a_name_keeps_the_name_already_on_that_row(drafts):
    create(drafts)
    call(drafts, {"operation": "create_draft_version", "session_id": "d1", "label": "Before review"})

    status, body = call(drafts, {"operation": "create_draft_version", "session_id": "d1"})

    assert (status, body["rev"], body["label"]) == (200, 1, "Before review")
    saved = versions_by_rev(drafts)[1]
    assert (saved["label"], "ttl" in saved) == ("Before review", False)


def test_saving_a_named_version_over_an_existing_row_names_it(drafts):
    create(drafts)
    call(drafts, {"operation": "create_draft_version", "session_id": "d1"})

    status, body = call(drafts, {"operation": "create_draft_version", "session_id": "d1", "label": "Final"})

    assert (status, body["label"]) == (200, "Final")
    assert versions_by_rev(drafts)[1]["label"] == "Final"


def test_a_saved_version_carries_section_hashes_and_reads_the_draft_consistently(drafts, monkeypatch):
    from shared import draft_versions as dv

    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "Now"}, "section_order": ORDER})
    seen = []
    real = drafts.table.get_item
    monkeypatch.setattr(drafts.table, "get_item", lambda **kw: seen.append(kw) or real(**kw))

    call(drafts, {"operation": "create_draft_version", "session_id": "d1"})

    assert seen[0]["ConsistentRead"] is True
    assert versions_by_rev(drafts)[2]["section_hashes"] == dv.section_hashes({"summary": "Now"})


def test_a_failure_deleting_version_rows_is_logged(drafts, monkeypatch, capsys):
    create(drafts)

    def fail(**_):
        raise ClientError({"Error": {"Code": "ProvisionedThroughputExceededException", "Message": "slow down"}}, "Query")

    monkeypatch.setattr(drafts._version_table, "query", fail)
    status, body = call(drafts, {"operation": "delete_draft", "session_id": "d1"})

    assert (status, body["deleted"]) == (200, True)
    assert "delete_draft_versions failed after 0 rows: ClientError" in capsys.readouterr().out


def test_a_conflict_logs_its_error_code(drafts, capsys):
    create(drafts)
    call(drafts, {"operation": "update_draft", "session_id": "d1", "title": "A", "expected_rev": 1})

    call(drafts, {"operation": "update_draft", "session_id": "d1", "title": "B", "expected_rev": 1})

    assert "update_draft failed: ConditionalCheckFailedException conflict=True too_large=False" in capsys.readouterr().out


def sha(text):
    import hashlib

    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def seed_ai(drafts, sections, before, rev=5, **extra):
    """A draft as assemble leaves it: each rewritten section's earlier text kept in its slot."""
    import gzip

    drafts.test_table.put_item(Item={
        "user_id": "user-1", "session_id": "d1", "title": "Bridge", "document_identifier": "Grant A",
        "sections": sections, "section_order": ORDER, "status": "editing_sections", "rev": rev,
        "last_modified": "2026-10-01T00:00:00+00:00", "last_write_source": "ai_generated",
        "ai_swap": {sid: {"other_gz": gzip.compress(text.encode("utf-8")), "current_hash": sha(sections[sid]), "showing": "ai"}
                    for sid, text in before.items()},
        **extra,
    })


def swap(drafts, section_id="summary", expected_rev=5):
    return call(drafts, {"operation": "swap_ai_text", "session_id": "d1", "section_id": section_id, "expected_rev": expected_rev})


def no_secrets(payload):
    text = json.dumps(payload)
    return "other_gz" not in text and "current_hash" not in text and "ai_swap" not in text


def image_of(item):
    from boto3.dynamodb.types import TypeSerializer

    serialize = TypeSerializer().serialize
    return {k: serialize(v) for k, v in item.items()}


def test_undo_then_redo_restores_the_ai_text_byte_for_byte_and_leaves_two_versions(drafts):
    from conftest import FUNCTIONS, SHARED_LAYER, load_handler

    ai_text = "We will repair the bridge — café ✓\n"
    seed_ai(drafts, {"summary": ai_text, "budget": "Kept"}, {"summary": "My first try"})
    states = [stored(drafts)]

    status, undone = swap(drafts)
    states.append(stored(drafts))
    assert (status, undone["rev"], undone["aiSwap"]) == (200, 6, {"summary": "before"})
    assert undone["draft"]["sections"] == {"summary": "My first try", "budget": "Kept"}
    assert undone["draft"]["aiSwap"] == {"summary": "before"}
    assert no_secrets(undone)
    assert states[1]["last_write_source"] == "ai_undo"
    assert "summary" in states[1]["section_saved_at"]

    status, redone = swap(drafts, expected_rev=6)
    states.append(stored(drafts))
    assert (status, redone["rev"], redone["aiSwap"]) == (200, 7, {"summary": "ai"})
    assert states[2]["sections"]["summary"].encode("utf-8") == ai_text.encode("utf-8")
    assert states[2]["last_write_source"] == "ai_redo"

    writer = load_handler(FUNCTIONS / "draft-version-writer" / "lambda_function.py", "draft_version_writer_swap", [SHARED_LAYER])
    records = [
        {"eventID": f"e-{n}", "eventName": "MODIFY",
         "dynamodb": {"SequenceNumber": str(n), "OldImage": image_of(old), "NewImage": image_of(new)}}
        for n, (old, new) in enumerate(zip(states, states[1:]), start=1)
    ]
    assert writer.lambda_handler({"Records": records}, None) == {"batchItemFailures": []}
    rows = sorted(drafts.test_versions.scan()["Items"], key=lambda r: r["rev"])
    assert [(int(r["rev"]), r["source"], r["changed_sections"]) for r in rows] == [
        (6, "ai_undo", ["summary"]), (7, "ai_redo", ["summary"]),
    ]
    from shared import draft_versions as dv
    assert "ai_swap" not in dv.decompress_body(rows[0]["body_gz"])


def test_a_swap_against_a_stale_rev_is_a_409_and_changes_nothing(drafts):
    seed_ai(drafts, {"summary": "AI"}, {"summary": "Mine"})

    status, body = swap(drafts, expected_rev=4)

    assert (status, body["error"]) == (409, "conflict")
    assert body["current"]["sections"] == {"summary": "AI"}
    assert no_secrets(body)
    row = stored(drafts)
    assert (row["sections"], row["rev"], row["ai_swap"]["summary"]["showing"]) == ({"summary": "AI"}, Decimal(5), "ai")


def test_a_user_edit_clears_the_slot_so_a_swap_is_refused(drafts):
    seed_ai(drafts, {"summary": "AI", "budget": "AI budget"}, {"summary": "Mine", "budget": "Old budget"})

    _, saved = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "AI, edited", "budget": "AI budget"},
                             "section_order": ORDER, "expected_rev": 5, "last_write_source": "autosave"})

    assert saved["aiSwap"] == {"budget": "ai"}
    assert set(stored(drafts)["ai_swap"]) == {"budget"}
    status, body = swap(drafts, expected_rev=6)
    assert (status, body["error"]) == (409, "ai_text_changed")


def test_an_autosave_of_unchanged_text_keeps_the_slot(drafts):
    seed_ai(drafts, {"summary": "AI"}, {"summary": "Mine"})

    status, saved = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "AI"},
                                  "section_order": ORDER, "last_write_source": "autosave"})

    assert (status, saved["aiSwap"]) == (200, {"summary": "ai"})
    assert no_secrets(saved)
    assert swap(drafts, expected_rev=6)[0] == 200


def test_slots_that_would_push_the_application_past_the_cap_are_dropped_without_failing_the_save(drafts):
    import random

    hard_to_compress = "".join(random.Random(1).choices("abcdefghijklmnopqrstuvwxyz0123456789", k=200_000))
    seed_ai(drafts, {"summary": "AI"}, {"summary": hard_to_compress})

    status, saved = call(drafts, {"operation": "update_draft", "session_id": "d1", "sections": {"summary": "AI", "budget": "word " * 46_000},
                                  "section_order": ORDER})

    assert (status, saved["aiSwap"]) == (200, {})
    assert stored(drafts)["ai_swap"] == {}


def test_get_draft_shows_which_text_each_section_holds_and_nothing_else(drafts):
    seed_ai(drafts, {"summary": "AI"}, {"summary": "Mine"})

    status, body = call(drafts, {"operation": "get_draft", "session_id": "d1"})

    assert (status, body["aiSwap"], body["sections"]) == (200, {"summary": "ai"}, {"summary": "AI"})
    assert no_secrets(body)


def test_a_restore_clears_the_slots_of_the_sections_it_changes(drafts):
    seed_ai(drafts, {"summary": "AI", "budget": "AI budget"}, {"summary": "Mine", "budget": "Old budget"})
    version(drafts, 2, {"sections": {"summary": "Then", "budget": "AI budget"}, "section_order": ORDER})

    status, body = call(drafts, {"operation": "restore_draft_version", "session_id": "d1", "rev": 2})

    assert (status, body["aiSwap"]) == (200, {"budget": "ai"})
    assert set(stored(drafts)["ai_swap"]) == {"budget"}
    assert no_secrets(body)


def test_a_swap_on_a_section_without_a_slot_or_a_missing_draft_is_refused(drafts):
    seed_ai(drafts, {"summary": "AI", "budget": "Typed"}, {"summary": "Mine"})

    assert swap(drafts, section_id="budget")[1]["error"] == "ai_text_changed"
    assert call(drafts, {"operation": "swap_ai_text", "session_id": "nope", "section_id": "summary", "expected_rev": 1})[0] == 404
    assert call(drafts, {"operation": "swap_ai_text", "session_id": "d1", "section_id": "summary"})[0] == 400


def test_undo_slots_are_neither_versioned_nor_a_change_of_work():
    import sys

    from conftest import SHARED_LAYER

    sys.path.insert(0, str(SHARED_LAYER))
    try:
        from shared import draft_versions as dv
    finally:
        sys.path.remove(str(SHARED_LAYER))
    old = {"sections": {"summary": "AI"}, "ai_swap": {"summary": {"showing": "ai"}}}
    new = {"sections": {"summary": "AI"}, "ai_swap": {}}

    assert "ai_swap" not in dv.snapshot_content(old)
    assert dv.is_content_change(old, new) is False


def test_a_failed_list_answers_a_json_body_not_a_dict(drafts, monkeypatch):
    def throttled(**_):
        raise ClientError({"Error": {"Code": "ProvisionedThroughputExceededException", "Message": "slow down"}}, "Query")

    monkeypatch.setattr(drafts.table, "query", throttled)
    res = drafts.lambda_handler(http_event({"operation": "list_drafts_by_user_id"}, sub="user-1"), None)

    assert res["statusCode"] == 429
    assert isinstance(res["body"], str)
    assert json.loads(res["body"]) == {"error": "Request limit exceeded"}
    assert res["headers"] == {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"}


def test_a_failed_save_answers_json_with_its_message_and_nothing_else(drafts, monkeypatch):
    create(drafts)

    def broken(**_):
        raise ClientError({"Error": {"Code": "InternalServerError", "Message": "secret detail"}}, "UpdateItem")

    monkeypatch.setattr(drafts.table, "update_item", broken)
    res = drafts.lambda_handler(http_event({"operation": "update_draft", "session_id": "d1", "title": "T"}, sub="user-1"), None)

    assert res["statusCode"] == 500
    assert set(res) == {"statusCode", "headers", "body"}
    assert json.loads(res["body"]) == {"error": "Failed to update the draft due to a database error."}


def test_deleting_every_draft_of_a_user_is_not_an_operation(drafts):
    create(drafts)

    status, body = call(drafts, {"operation": "delete_user_drafts"})

    assert (status, body["error"]) == (400, "Validation error")
    assert len(drafts.test_table.scan()["Items"]) == 1


def test_the_list_filters_on_the_grant_exactly_as_sent(drafts):
    create(drafts)

    _, mine = call(drafts, {"operation": "list_drafts_by_user_id", "document_identifier": "Grant A"})
    _, literal = call(drafts, {"operation": "list_drafts_by_user_id", "document_identifier": "undefined"})
    _, every = call(drafts, {"operation": "list_drafts_by_user_id"})

    assert [d["sessionId"] for d in mine] == ["d1"]
    assert literal == []
    assert [d["sessionId"] for d in every] == ["d1"]
