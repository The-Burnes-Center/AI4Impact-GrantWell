import json
import sys
from decimal import Decimal

import pytest

from conftest import SHARED_LAYER


@pytest.fixture
def shared():
    sys.path.insert(0, str(SHARED_LAYER))
    try:
        from shared import api_gateway, document_keys

        yield api_gateway, document_keys
    finally:
        sys.path.remove(str(SHARED_LAYER))


def jwt_event(claims, body):
    return {"requestContext": {"authorizer": {"jwt": {"claims": claims}}}, "body": body}


def test_the_caller_is_the_jwt_sub_whatever_the_body_says(shared):
    api, _ = shared
    sub, owner, claims, event = api.caller_from_event(
        jwt_event({"sub": "sub-1", "cognito:username": "alex"}, json.dumps({"user_id": "someone-else", "x": 1}))
    )
    assert (sub, owner, claims["sub"]) == ("sub-1", "alex", "sub-1")
    assert event["body"] == {"user_id": "sub-1", "x": 1}


def test_the_owner_falls_back_to_the_sub_and_bad_json_is_an_empty_body(shared):
    api, _ = shared
    _, owner, _, event = api.caller_from_event(jwt_event({"sub": "sub-1"}, "{not json"))
    assert owner == "sub-1"
    assert event["body"] == {"user_id": "sub-1"}


@pytest.mark.parametrize("event", [{"requestContext": {"http": {}}}, jwt_event({"email": "a@b.c"}, "{}"), jwt_event(None, "{}")])
def test_missing_claims_name_no_caller(shared, event):
    api, _ = shared
    assert api.caller_from_event(event) is None
    assert api.unauthorized_response() == {
        "statusCode": 401,
        "headers": {"Access-Control-Allow-Origin": "*"},
        "body": '{"error": "Unauthorized: missing JWT claims"}',
    }


def test_json_responses_carry_dynamodb_numbers(shared):
    api, _ = shared
    assert api.json_response(200, {"rev": Decimal("3")}) == {
        "statusCode": 200,
        "headers": {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"},
        "body": '{"rev": 3}',
    }
    assert api.json_response(200, {}, content_type=False)["headers"] == {"Access-Control-Allow-Origin": "*"}


def test_only_the_owners_own_keys_are_kept_once_each(shared):
    _, keys = shared
    assert keys.own_document_keys(None, "alex") is None
    assert keys.own_document_keys(
        ["alex/a.pdf", "alex/a.pdf", "sam/b.pdf", "alex/../sam/c.pdf", "alex/./d.pdf", 7, "alexis/e.pdf"], "alex"
    ) == ["alex/a.pdf"]
