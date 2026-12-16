"""
Shape, codec and retention rules for draft version snapshots.

Invariant, relied on by both writers and the UI: version row `rev = N` holds the
draft content as it stood at draft revision N, and `source` names the write that
*produced* that state. So an `ai_generated` row is the text the AI wrote, and
restoring a row gives you exactly the content the panel previewed.

Undoing a generation therefore means restoring the row immediately *below* the
`ai_generated` row, not the row itself.

The exception is `pre_restore`: a restore writes the state it is about to
replace when that rev has no row yet, and the stream's record for the rev
gives the row its real source if it arrives later.

Bodies are gzipped JSON stored inline on the version item. Everything goes
through compress_body/decompress_body so the store can move to S3 later without
touching callers.
"""

import gzip
import hashlib
import json
from decimal import Decimal

from . import draft_sections as ds

CONTENT_KEYS = (
    "title",
    "status",
    "sections",
    "section_order",
    "project_basics",
    "questionnaire",
    "additional_info",
    "uploaded_files",
)

# `status` is excluded: a step move rewrites it and nothing else.
WORK_KEYS = tuple(key for key in CONTENT_KEYS if key != "status")

# 400KB DynamoDB item limit less headroom for metadata.
MAX_BODY_BYTES = 380 * 1024

UNLABELED_TTL_SECONDS = 90 * 86400

MAX_UNLABELED_VERSIONS = 50


def draft_key(user_id, session_id):
    """Partition key for the version table."""
    return f"{user_id}#{session_id}"


def json_default(o):
    """json.dumps fallback for the types DynamoDB hands back."""
    if isinstance(o, Decimal):
        return int(o) if o == o.to_integral_value() else float(o)
    if isinstance(o, (set, frozenset)):
        return list(o)
    if isinstance(o, bytes):
        return o.decode("utf-8", "replace")
    if hasattr(o, "value"):  # boto3 Binary
        return None
    raise TypeError(f"Object of type {type(o).__name__} is not JSON serializable")


def snapshot_content(item):
    """Project a draft item down to the attributes we version."""
    return {key: item.get(key) for key in CONTENT_KEYS if item.get(key) is not None}


def _same(a, b):
    return json.dumps(a, sort_keys=True, default=json_default) == json.dumps(b, sort_keys=True, default=json_default)


def _comparable_sections(old_image, new_image):
    """Both images' sections keyed alike, so a row converting from name keys to ids is no change."""
    if not ds.is_keyed_by_id(old_image) and not ds.is_keyed_by_id(new_image):
        return old_image.get("sections") or {}, new_image.get("sections") or {}
    other_order = new_image.get("section_order") or old_image.get("section_order")
    old_sections, _ = ds.normalize_item(old_image, other_order)
    new_sections, _ = ds.normalize_item(new_image, other_order)
    return old_sections, new_sections


def is_content_change(old_image, new_image):
    """True when a change touched user work rather than only bookkeeping."""
    old_sections, new_sections = _comparable_sections(old_image, new_image)
    if not _same(old_sections, new_sections):
        return True
    if ds.is_keyed_by_id(old_image) and not _same(old_image.get("section_order"), new_image.get("section_order")):
        return True
    for key in WORK_KEYS:
        if key in ("sections", "section_order"):
            continue
        if not _same(old_image.get(key), new_image.get(key)):
            return True
    return False


def changed_section_keys(old_image, new_image):
    """Sections whose text differs between two draft images: ids, or names for rows keyed by name."""
    return changed_sections(*_comparable_sections(old_image, new_image))


def changed_sections(old_sections, new_sections):
    """Section keys (ids; names on rows keyed by name) whose text differs between two sections maps."""
    old_sections = old_sections or {}
    new_sections = new_sections or {}
    names = set(old_sections.keys()) | set(new_sections.keys())
    return sorted(n for n in names if old_sections.get(n) != new_sections.get(n))


def word_count(text):
    if not text or not isinstance(text, str):
        return 0
    return len(text.split())


def section_word_counts(sections):
    return {name: word_count(text) for name, text in (sections or {}).items()}


def section_hashes(sections):
    """Per-section fingerprint the UI recomputes over its own text to tell which sections a version differs in."""
    return {
        name: hashlib.sha256((text if isinstance(text, str) else "").encode("utf-8")).hexdigest()[:16]
        for name, text in (sections or {}).items()
    }


def compress_body(content):
    """gzip a snapshot body. Returns bytes ready for a DynamoDB Binary attribute."""
    raw = json.dumps(content, default=json_default, separators=(",", ":")).encode("utf-8")
    return gzip.compress(raw)


def decompress_body(blob):
    """Inverse of compress_body. Accepts bytes or a boto3 Binary."""
    raw = blob.value if hasattr(blob, "value") else blob
    return json.loads(gzip.decompress(bytes(raw)).decode("utf-8"))


def build_version_item(user_id, session_id, rev, content, created_at, source=None,
                       label=None, changed=None, ttl=None, restored_from=None):
    """Assemble a version row, recording it as oversize rather than failing the
    write when the compressed body will not fit."""
    counts = section_word_counts(content.get("sections"))
    item = {
        "draft_key": draft_key(user_id, session_id),
        "rev": int(rev),
        "created_at": created_at,
        "changed_sections": changed or [],
        "section_word_counts": counts,
        "section_hashes": section_hashes(content.get("sections")),
        "total_word_count": sum(counts.values()),
    }
    if restored_from is not None:
        item["restored_from"] = int(restored_from)
    if source:
        item["source"] = source
    if label:
        item["label"] = label
    elif ttl is not None:
        item["ttl"] = int(ttl)

    body = compress_body(content)
    if len(body) > MAX_BODY_BYTES:
        item["oversize"] = True
        item["body_bytes"] = len(body)
    else:
        item["body_gz"] = body
        item["body_bytes"] = len(body)

    return item
