"""
DynamoDB Stream consumer for the draft table: turns every change to a user's
work into a version snapshot.

Snapshots the NewImage — the state each write produced — so the row a user picks
in the panel is literally the content they will get back. A stream record cannot
identify its author, so writers stamp `last_write_source` on the draft row and
this reads it from the NewImage.

Capture is server-side rather than client-side because there are many client
write paths plus a server-side writer (draft-pipeline/assemble), and the
AI-generated writes — the ones most in need of a baseline — never pass through
the browser.

A REMOVE drops the draft's history, so rows written from records still in
flight when the draft was deleted do not outlive it.
"""

import base64
import os
from datetime import datetime, timezone

import boto3
from botocore.exceptions import ClientError
from boto3.dynamodb.conditions import Key
from boto3.dynamodb.types import TypeDeserializer

from shared import draft_versions as dv

DRAFT_VERSION_TABLE_NAME = os.environ["DRAFT_VERSION_TABLE_NAME"]
SNAPSHOT_MIN_INTERVAL_SECONDS = int(os.environ.get("SNAPSHOT_MIN_INTERVAL_SECONDS", "300"))

dynamodb = boto3.resource("dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1"))
table = dynamodb.Table(DRAFT_VERSION_TABLE_NAME)

_deserializer = TypeDeserializer()

MARKER = "draft-version-writer failed on "

MERGEABLE_SOURCES = ("autosave", "ai_generated", "ai_regenerated")

# Rows a user or a restore wrote ahead of the stream; the stream's record for that rev belongs on them.
SNAPSHOT_SOURCES = ("manual_snapshot", "pre_restore")


# Lambda delivers stream binaries as base64 text; TypeDeserializer only accepts bytes.
def _stream_value(value):
    (kind, inner), = value.items()
    if kind == "B" and isinstance(inner, str):
        return {"B": base64.b64decode(inner)}
    if kind == "BS":
        return {"BS": [base64.b64decode(v) if isinstance(v, str) else v for v in inner]}
    if kind == "M":
        return {"M": {k: _stream_value(v) for k, v in inner.items()}}
    if kind == "L":
        return {"L": [_stream_value(v) for v in inner]}
    return value


def _plain(image):
    if not image:
        return {}
    return {key: _deserializer.deserialize(_stream_value(value)) for key, value in image.items()}


def _record_timestamp(record):
    approximate = (record.get("dynamodb") or {}).get("ApproximateCreationDateTime")
    if approximate:
        try:
            return datetime.fromtimestamp(float(approximate), tz=timezone.utc).isoformat()
        except (TypeError, ValueError, OSError):
            pass
    return datetime.now(timezone.utc).isoformat()


def _newest_version(draft_key):
    response = table.query(
        KeyConditionExpression=Key("draft_key").eq(draft_key),
        ProjectionExpression="#r, created_at, #src, #lbl, changed_sections, episode_started_at",
        ExpressionAttributeNames={"#r": "rev", "#src": "source", "#lbl": "label"},
        ScanIndexForward=False,
        Limit=1,
        ConsistentRead=True,
    )
    items = response.get("Items", [])
    return items[0] if items else None


def _parse_time(value):
    parsed = datetime.fromisoformat(str(value))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _superseded_row(draft_key, source, changed, created_at):
    """One editing episode should leave one row, holding its latest text.

    An episode has a fixed length from its first row, so steady typing still
    leaves a row every SNAPSHOT_MIN_INTERVAL_SECONDS. AI sources always
    collapse within it: one generation is written twice.
    """
    if source not in MERGEABLE_SOURCES:
        return None

    newest = _newest_version(draft_key)
    if not newest or newest.get("source") != source or newest.get("label"):
        return None
    if source == "autosave" and sorted(newest.get("changed_sections") or []) != sorted(changed or []):
        return None
    # Rows without one predate episodes or began as a user's snapshot, which a merge must not delete.
    if not newest.get("episode_started_at"):
        return None

    try:
        elapsed = (_parse_time(created_at) - _parse_time(newest["episode_started_at"])).total_seconds()
    except (TypeError, ValueError):
        return None
    return newest if elapsed < SNAPSHOT_MIN_INTERVAL_SECONDS else None


def _delete_unless_labeled(draft_key, rev):
    """A row labelled after it was read is kept."""
    try:
        table.delete_item(
            Key={"draft_key": draft_key, "rev": int(rev)},
            ConditionExpression="attribute_not_exists(#lbl)",
            ExpressionAttributeNames={"#lbl": "label"},
        )
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise


def _version_revs(draft_key):
    # Rows carry whole application bodies, so one page stops at 1 MB long before the last row.
    items, start_key = [], None
    while True:
        query = {
            "KeyConditionExpression": Key("draft_key").eq(draft_key),
            "ProjectionExpression": "#r, #lbl",
            "ExpressionAttributeNames": {"#r": "rev", "#lbl": "label"},
            "ScanIndexForward": False,
        }
        if start_key:
            query["ExclusiveStartKey"] = start_key
        response = table.query(**query)
        items.extend(response.get("Items", []))
        start_key = response.get("LastEvaluatedKey")
        if not start_key:
            return items


def _prune(draft_key):
    unlabeled = [item for item in _version_revs(draft_key) if not item.get("label")]
    for item in unlabeled[dv.MAX_UNLABELED_VERSIONS:]:
        _delete_unless_labeled(draft_key, item["rev"])


def _delete_history(draft_key):
    """Snapshots carry contact and organisation data, so they go with the draft.

    Stream records for one draft arrive in order, so this runs after every
    write that could still have produced a row for it.
    """
    items = _version_revs(draft_key)
    with table.batch_writer() as batch:
        for item in items:
            batch.delete_item(Key={"draft_key": draft_key, "rev": item["rev"]})
    return len(items)


def _merge_into_snapshot(item):
    names = {"#r": "rev", "#src": "source", "#chg": "changed_sections", "#hash": "section_hashes"}
    values = {
        ":src": item["source"],
        ":chg": item["changed_sections"],
        ":hash": item["section_hashes"],
        ":manual": SNAPSHOT_SOURCES[0],
        ":pre": SNAPSHOT_SOURCES[1],
    }
    update = "SET #src = :src, #chg = :chg, #hash = :hash"
    if "restored_from" in item:
        update += ", #rf = :rf"
        names["#rf"] = "restored_from"
        values[":rf"] = item["restored_from"]
    try:
        table.update_item(
            Key={"draft_key": item["draft_key"], "rev": item["rev"]},
            UpdateExpression=update,
            ConditionExpression="attribute_exists(#r) AND #src IN (:manual, :pre)",
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise
    return True


def process(record, info=None):
    """Snapshot one stream record; returns the decision it took."""
    info = {} if info is None else info
    event_name = record.get("eventName")
    stream = record.get("dynamodb") or {}
    old_image = _plain(stream.get("OldImage"))
    new_image = _plain(stream.get("NewImage"))
    info["rev"] = (new_image or old_image).get("rev")
    info["source"] = new_image.get("last_write_source")

    user_id = new_image.get("user_id") or old_image.get("user_id")
    session_id = new_image.get("session_id") or old_image.get("session_id")

    if event_name == "REMOVE":
        if user_id and session_id:
            info["deleted"] = _delete_history(dv.draft_key(user_id, session_id))
        return "skipped_deleted"

    if event_name not in ("INSERT", "MODIFY") or not new_image:
        return "skipped_no_change"

    # INSERT is the blank draft, which is worth a row of its own: it is the
    # "before anything was written" point users restore to.
    if event_name == "MODIFY":
        if not old_image or not dv.is_content_change(old_image, new_image):
            return "skipped_no_change"

    if not user_id or not session_id:
        return "skipped_no_change"

    draft_key = dv.draft_key(user_id, session_id)
    rev = int(new_image.get("rev") or 0)
    if event_name == "INSERT":
        source = "initial"
    else:
        source = new_image.get("last_write_source") or "autosave"
        # A surviving `status_change` row carries work the browser had not flushed yet.
        if source == "status_change":
            source = "autosave"
    created_at = _record_timestamp(record)
    changed = dv.changed_section_keys(old_image, new_image)
    info["source"] = source
    info["changed"] = len(changed)

    superseded = _superseded_row(draft_key, source, changed, created_at)
    if superseded is not None and source != "autosave":
        changed = sorted(set(changed) | set(superseded.get("changed_sections") or []))

    # assemble's AI writes leave a restore's attribute in place, so only a restore's own write may carry it.
    restored_from = new_image.get("last_restored_from") if source == "restore" else None
    item = dv.build_version_item(
        user_id=user_id,
        session_id=session_id,
        rev=rev,
        content=dv.snapshot_content(new_image),
        created_at=created_at,
        source=source,
        changed=changed,
        ttl=int(datetime.now(timezone.utc).timestamp()) + dv.UNLABELED_TTL_SECONDS,
        restored_from=restored_from,
    )
    if source in MERGEABLE_SOURCES:
        item["episode_started_at"] = superseded["episode_started_at"] if superseded is not None else created_at

    decision = "merged" if superseded is not None else "written"
    try:
        table.put_item(
            Item=item,
            ConditionExpression="attribute_not_exists(#r)",
            ExpressionAttributeNames={"#r": "rev"},
        )
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        if not _merge_into_snapshot(item):
            return "duplicate"
        decision = "merged_into_snapshot"

    # Written before deleting, so a failure here leaves a spare row rather than
    # a hole in the history.
    if superseded is not None and int(superseded["rev"]) != rev:
        try:
            _delete_unless_labeled(draft_key, superseded["rev"])
        except ClientError as error:
            print(f"Could not collapse superseded version {superseded['rev']}: {error}")

    _prune(draft_key)
    return decision


def _log_line(decision, record, info):
    fields = [f"decision={decision}", f"event={record.get('eventID')}", f"rev={info.get('rev')}",
              f"source={info.get('source')}", f"changed={info.get('changed', 0)}"]
    if "deleted" in info:
        fields.append(f"deleted={info['deleted']}")
    return " ".join(fields)


def _record_draft_key(record):
    stream = record.get("dynamodb") or {}
    for part in ("Keys", "NewImage", "OldImage"):
        image = stream.get(part) or {}
        user_id = (image.get("user_id") or {}).get("S")
        session_id = (image.get("session_id") or {}).get("S")
        if user_id and session_id:
            return dv.draft_key(user_id, session_id)
    return None


def lambda_handler(event, context):
    # Later records for a failed draft must not land before it is retried; other drafts carry on,
    # since the batch is dropped to the failure queue once retries run out.
    failed, held, hold_all, deferred = [], set(), False, 0
    for record in event.get("Records", []):
        # Stream checkpoints are by sequence number; an eventID fails the whole batch.
        sequence = (record.get("dynamodb") or {}).get("SequenceNumber")
        key = _record_draft_key(record)
        if hold_all or (failed and (key is None or key in held)):
            failed.append(sequence)
            deferred += 1
            continue
        info = {}
        try:
            decision = process(record, info)
        except Exception as error:  # noqa: BLE001 - reported for retry below
            print(f"{MARKER}{record.get('eventID')}: {error} {_log_line('failed', record, info)}")
            failed.append(sequence)
            if key is None:
                hold_all = True
            else:
                held.add(key)
            continue
        print(f"draft-version-writer {_log_line(decision, record, info)}")
    if deferred:
        print(f"draft-version-writer deferred={deferred} behind a failure of the same draft")
    return {"batchItemFailures": [{"itemIdentifier": sequence} for sequence in failed]}
