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
