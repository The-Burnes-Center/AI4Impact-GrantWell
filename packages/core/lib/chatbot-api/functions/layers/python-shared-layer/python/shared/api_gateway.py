"""API Gateway plumbing shared by the draft and session Lambdas."""

import json

from .draft_versions import json_default

CORS_HEADERS = {'Access-Control-Allow-Origin': '*'}


def json_response(status_code, payload, content_type=True):
    """A proxy response with a JSON body; DynamoDB's Decimal/Binary values serialize too."""
    headers = {**CORS_HEADERS, 'Content-Type': 'application/json'} if content_type else dict(CORS_HEADERS)
    return {'statusCode': status_code, 'headers': headers, 'body': json.dumps(payload, default=json_default)}


def unauthorized_response():
    return {
        'statusCode': 401,
        'headers': dict(CORS_HEADERS),
        'body': json.dumps({'error': 'Unauthorized: missing JWT claims'}),
    }


def caller_from_event(event):
    """(sub, owner, claims, event) for a call through API Gateway, or None without JWT claims.

    The returned event's body is a dict whose user_id is the JWT's sub, so a client can't name
    another user. Library keys start with the owner (the Cognito username), which can differ from sub.
    """
    try:
        claims = event['requestContext']['authorizer']['jwt']['claims']
        sub = claims['sub']
    except (KeyError, TypeError):
        return None
    owner = claims.get('cognito:username') or claims.get('username') or sub
    raw = event.get('body')
    if isinstance(raw, str):
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {}
    else:
        body = dict(raw or {})
    body['user_id'] = sub
    return sub, owner, claims, {**event, 'body': body}
