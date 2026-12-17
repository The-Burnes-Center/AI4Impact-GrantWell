import json
import sys
from pathlib import Path

import pytest

from conftest import SHARED_LAYER

FIXTURE = json.loads((Path(__file__).resolve().parents[1] / "fixtures" / "section-ids.json").read_text())


@pytest.fixture
def ds():
    sys.path.insert(0, str(SHARED_LAYER))
    try:
        from shared import draft_sections

        yield draft_sections
    finally:
        sys.path.remove(str(SHARED_LAYER))


def test_section_ids_slug_the_same_way_as_the_js_and_ui_copies(ds):
    for name, slug in FIXTURE["slugs"]:
        assert ds.section_slug(name) == slug


def test_a_keyed_row_keeps_its_own_order_first_unlike_the_js_outline_merge(ds):
    case = FIXTURE["keyedOrderMerge"]
    sections, order = ds.normalize(case["sections"], case["sectionOrder"], case["otherOrder"])
    assert sections == case["sections"]
    assert [ref["id"] for ref in order] == case["pythonOrder"]
