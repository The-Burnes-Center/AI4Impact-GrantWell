"""
This Lambda function handles draft management for the draft editor application.
It supports creating, retrieving, updating, and deleting drafts stored in a DynamoDB table.
The function also lists drafts by user ID and deletes all drafts for a user.
"""

import gzip
import hashlib
import os
import uuid
import boto3
from botocore.exceptions import ClientError
import json
from datetime import datetime, timezone
from boto3.dynamodb.conditions import Key, Attr
from pydantic import ValidationError
from shared.models import DraftOperationRequest, parse_lambda_event_body
from shared import draft_sections as ds
from shared import draft_versions as dv

# Retrieve DynamoDB table name from environment variables
DDB_TABLE_NAME = os.environ["DRAFT_TABLE_NAME"]

# Initialize a DynamoDB resource using boto3 with a specific AWS region
dynamodb = boto3.resource("dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1"))
# Connect to the specified DynamoDB table
table = dynamodb.Table(DDB_TABLE_NAME)

DRAFT_VERSION_TABLE_NAME = os.environ.get("DRAFT_VERSION_TABLE_NAME")
_version_table = dynamodb.Table(DRAFT_VERSION_TABLE_NAME) if DRAFT_VERSION_TABLE_NAME else None


def _supported_state_codes():
    try:
        states = json.loads(os.environ.get("SUPPORTED_STATES") or "[]")
    except ValueError:
        return set()
    if not isinstance(states, list):
        return set()
    return {s["code"] for s in states if isinstance(s, dict) and isinstance(s.get("code"), str)}


SUPPORTED_STATE_CODES = _supported_state_codes()
SINGLE_STATE = (os.environ.get("SINGLE_STATE") or "").strip().upper()


def effective_state_code(raw):
    """Same check as effectiveStateCode in grantwell-shared."""
    if SINGLE_STATE:
        return SINGLE_STATE
    code = str(raw or "").strip().upper()
    return code if code in SUPPORTED_STATE_CODES else ""


def _now_iso():
    """ISO-8601 UTC. last_modified is the LastModifiedIndex sort key, so it has
    to sort lexicographically against the ISO values clients send."""
    return datetime.now(timezone.utc).isoformat()


def _dumps(payload):
    """json.dumps that survives the Decimal/Binary values DynamoDB returns."""
    return json.dumps(payload, default=dv.json_default)


AI_WRITE_SOURCES = ("ai_generated", "ai_regenerated")

ITEM_LIMIT_BYTES = 400 * 1024

# Undo slots are a convenience; past this the write drops them rather than risk the 400 KB limit.
AI_SWAP_LIMIT_BYTES = 350 * 1024


def _swap_bytes(slots):
    total = 0
    for section_id, slot in (slots or {}).items():
        blob = slot.get('other_gz')
        raw = blob.value if hasattr(blob, 'value') else (blob or b'')
        total += len(section_id) + len(raw) + len(str(slot.get('current_hash', ''))) + 40
    return total


def _item_bytes(item):
    """Close to DynamoDB's own count: attribute names plus UTF-8 values."""
    plain = {key: value for key, value in item.items() if key != 'ai_swap'}
    return len(json.dumps(plain, default=dv.json_default, separators=(",", ":")).encode("utf-8")) + _swap_bytes(item.get('ai_swap'))


def _text_hash(text):
    return hashlib.sha256((text if isinstance(text, str) else "").encode("utf-8")).hexdigest()


def _ai_swap_view(item):
    return {section_id: slot.get('showing') for section_id, slot in (item.get('ai_swap') or {}).items()}


def _client_draft(item):
    """A draft as the browser sees it: undo slots reduced to which text each section shows."""
    if not item:
        return {}
    draft = {key: value for key, value in item.items() if key != 'ai_swap'}
    draft['aiSwap'] = _ai_swap_view(item)
    return draft


def _is_too_large(error):
    details = error.response.get("Error", {})
    return details.get("Code") == "ValidationException" and "size" in str(details.get("Message", "")).lower()


def _too_large_response():
    return _json_response(413, {
        'error': 'too_large',
        'message': 'This application is too large to save. Shorten a long section and try again.',
        'itemLimitBytes': ITEM_LIMIT_BYTES,
    })


def _conflict_response(current):
    return _json_response(409, {
        'error': 'conflict',
        'message': 'Draft was modified elsewhere',
        'current': _client_draft(current),
    })


def _sections_for_write(current, sections, section_order, source):
    """Sections keyed the way the row is, its order, and per-section user save times.

    A write without an order onto a row keyed by id is mapped onto that row's ids; a write and a
    row both keyed by name stay that way until a client that sends an order saves it.
    """
    if current is None:
        return sections, section_order, None
    if section_order is None and ds.is_keyed_by_id(current):
        sections, section_order = ds.normalize(sections, None, current.get("section_order"))
    if section_order is None:
        return sections, None, None
    current_sections, _ = ds.normalize_item(current, section_order)
    saved_at = dict(current.get("section_saved_at") or {})
    if source not in AI_WRITE_SOURCES:
        now = _now_iso()
        for section_id in dv.changed_sections(current_sections, sections):
            if section_id in sections:
                saved_at[section_id] = now
    return sections, section_order, saved_at


def _json_response(status_code, payload, extra=None):
    body = {
        'statusCode': status_code,
        'headers': {
            'Access-Control-Allow-Origin': '*',
            'Content-Type': 'application/json'
        },
        'body': _dumps(payload)
    }
    if extra:
        body.update(extra)
    return body

# Analytics tracking (mirrors grantwell-shared recordEvent in JS; see functions/analytics).
# Best-effort: any failure is swallowed so tracking never breaks a draft operation.
ANALYTICS_TABLE_NAME = os.environ.get("ANALYTICS_TABLE_NAME")
ANALYTICS_EVENT_TTL_SECONDS = 400 * 86400
_analytics_table = dynamodb.Table(ANALYTICS_TABLE_NAME) if ANALYTICS_TABLE_NAME else None


def record_event(event_type, user_id, state=None, nofo_name=None):
    if not _analytics_table or not user_id:
        return
    try:
        now = datetime.now(timezone.utc)
        iso = now.isoformat()
        item = {
            "pk": f"USER#{user_id}",
            "sk": f"EVT#{iso}#{uuid.uuid4()}",
            "event_type": event_type,
            "event_day": iso[:10],
            "event_sk": f"{event_type}#{iso}",
            "created_at": iso,
            "ttl": int(now.timestamp()) + ANALYTICS_EVENT_TTL_SECONDS,
        }
        if state:
            item["state"] = state.strip().upper()
        if nofo_name:
            item["nofo_name"] = str(nofo_name)
        _analytics_table.put_item(Item=item)
    except Exception as e:  # noqa: BLE001 - tracking must never fail the caller
        print(f"record_event failed (non-fatal): {e}")

# Define a function to add a draft or update an existing one in the DynamoDB table
def _own_document_keys(keys, owner):
    """The caller's own library keys, deduplicated; None (leave the stored selection alone) stays None."""
    if keys is None:
        return None
    return [k for k in dict.fromkeys(keys)
            if isinstance(k, str) and k.startswith(f"{owner}/") and not any(s in ('.', '..') for s in k.split('/'))]


def add_draft(session_id, user_id, sections, title, document_identifier, project_basics=None, questionnaire=None, last_modified=None, status=None, additional_info=None, uploaded_files=None, last_write_source=None, reached_step=None, section_order=None, document_keys=None):
    try:
        # Determine default status based on what data exists
        if status is None:
            if document_identifier and not project_basics:
                status = "project_basics"
            elif project_basics and not sections:
                status = "questionnaire"
            elif sections:
                status = "editing_sections"
            else:
                status = "project_basics"

        # Create a new item in DynamoDB
        item = {
            "user_id": user_id,
            "session_id": session_id,
            "title": title.strip() if title else "",
            "document_identifier": document_identifier,
            "sections": sections or {},
            "project_basics": project_basics or {},
            "questionnaire": questionnaire or {},
            "additional_info": additional_info or "",
            "uploaded_files": uploaded_files or [],
            # Empty, not absent: an application with no document_keys predates the library.
            "document_keys": document_keys or [],
            "last_modified": last_modified or _now_iso(),
            "status": status,
            "rev": 1,
            "last_write_source": last_write_source or "manual"
        }
        if reached_step:
            item["reached_steps"] = {reached_step}
        if section_order is not None:
            item["section_order"] = section_order
        elif not sections:
            item["section_order"] = []

        # Put the item in DynamoDB
        table.put_item(Item=item)

        # Return only the fields we project in queries
        response_item = {
            "sessionId": session_id,
            "title": item["title"],
            "documentIdentifier": item["document_identifier"],
            "lastModified": item["last_modified"],
            "status": item["status"],
            "rev": item["rev"]
        }

        return _json_response(200, response_item)
    except ClientError as error:
        print("Caught error: DynamoDB error - could not add draft")
        if _is_too_large(error):
            return _too_large_response()
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'error': str(error),
            'body': 'Failed to add the draft due to a database error.'
        }
    except Exception as general_error:
        print("Caught error: DynamoDB error - could not add draft")
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'error': str(general_error),
            'body': 'An unexpected error occurred while adding the draft.'
        }

# A function to retrieve a draft from DynamoDB based on session_id and user_id
def get_draft(session_id, user_id):
    # Initialize a variable to hold the response from DynamoDB
    response = {}
    try:
        # Attempt to retrieve an item using the session_id and user_id as keys
        response = table.get_item(Key={"user_id": user_id, "session_id": session_id})
    except ClientError as error:
        print("Caught error: DynamoDB error - could not get draft")
        # Handle specific error when the specified resource is not found in DynamoDB
        if error.response["Error"]["Code"] == "ResourceNotFoundException":
            # Return a 404 Not Found status code and message when the item is not found
            return {
                'statusCode': 404,
                'headers': {'Access-Control-Allow-Origin': '*'},  # Allow all domains for CORS
                'body': json.dumps(f"No record found with session id: {session_id}")
            }
        else:
            # Return a 500 Internal Server Error status for all other DynamoDB errors
            return {
                'statusCode': 500,
                'headers': {'Access-Control-Allow-Origin': '*'},  # Allow all domains for CORS
                'body': json.dumps('An unexpected error occurred')
            }

    # Prepare the response to the client with a 200 OK status if the item is successfully retrieved
    # Return the prepared response to the client
    return _json_response(200, _client_draft(response.get("Item")))

# Define a function to update a draft in the DynamoDB table
def update_draft(session_id, user_id, sections=None, title=None, document_identifier=None, project_basics=None, questionnaire=None, last_modified=None, status=None, additional_info=None, uploaded_files=None, expected_rev=None, last_write_source=None, section_order=None, document_keys=None, current_item=None, restored_from=None):
    try:
        # Prepare update expression and attribute values
        update_parts = []
        expression_values = {}
        expression_names = {}

        if current_item is None and (sections is not None or status is None):
            try:
                current_item = table.get_item(Key={"user_id": user_id, "session_id": session_id}).get("Item", {})
            except ClientError as read_error:
                print(f"Could not read the draft before updating it: {read_error}")

        if sections is not None:
            sections, section_order, saved_at = _sections_for_write(current_item, sections, section_order, last_write_source)
            update_parts.append("#sec = :sections")
            expression_values[":sections"] = sections
            expression_names["#sec"] = "sections"
            if section_order is not None:
                update_parts.append("#so = :section_order")
                expression_values[":section_order"] = section_order
                expression_names["#so"] = "section_order"
            if saved_at is not None:
                update_parts.append("#ssa = :section_saved_at")
                expression_values[":section_saved_at"] = saved_at
                expression_names["#ssa"] = "section_saved_at"
        elif section_order is not None:
            update_parts.append("#so = :section_order")
            expression_values[":section_order"] = section_order
            expression_names["#so"] = "section_order"

        if title is not None:
            update_parts.append("#ttl = :title")
            expression_values[":title"] = title.strip() if title else ""
            expression_names["#ttl"] = "title"
            
        if document_identifier is not None:
            update_parts.append("#doc = :doc_id")
            expression_values[":doc_id"] = document_identifier
            expression_names["#doc"] = "document_identifier"
            
        if project_basics is not None:
            update_parts.append("#pb = :project_basics")
            expression_values[":project_basics"] = project_basics
            expression_names["#pb"] = "project_basics"
            
        if questionnaire is not None:
            update_parts.append("#q = :questionnaire")
            expression_values[":questionnaire"] = questionnaire
            expression_names["#q"] = "questionnaire"

        if additional_info is not None:
            update_parts.append("#ai = :additional_info")
            expression_values[":additional_info"] = additional_info
            expression_names["#ai"] = "additional_info"

        if uploaded_files is not None:
            update_parts.append("#uf = :uploaded_files")
            expression_values[":uploaded_files"] = uploaded_files
            expression_names["#uf"] = "uploaded_files"

        if document_keys is not None:
            update_parts.append("#dk = :document_keys")
            expression_values[":document_keys"] = document_keys
            expression_names["#dk"] = "document_keys"

        if last_write_source is not None:
            update_parts.append("#lws = :last_write_source")
            expression_values[":last_write_source"] = last_write_source
            expression_names["#lws"] = "last_write_source"

        # The version writer copies this onto the restore's row; any other write clears it.
        expression_names["#lrf"] = "last_restored_from"
        remove_parts = []
        if restored_from is not None:
            update_parts.append("#lrf = :restored_from")
            expression_values[":restored_from"] = int(restored_from)
        else:
            remove_parts.append("#lrf")

        slots = (current_item or {}).get("ai_swap") or {}
        if slots:
            # A slot stays only while its section still holds the text it was made for.
            kept = {section_id: slot for section_id, slot in slots.items()
                    if sections is None or _text_hash(sections.get(section_id)) == slot.get("current_hash")}
            written = {"sections": sections, "project_basics": project_basics, "questionnaire": questionnaire,
                       "additional_info": additional_info, "uploaded_files": uploaded_files}
            prospective = {**current_item, **{k: v for k, v in written.items() if v is not None}, "ai_swap": kept}
            dropped = sorted(set(slots) - set(kept))
            if _item_bytes(prospective) > AI_SWAP_LIMIT_BYTES:
                expression_names["#swap"] = "ai_swap"
                update_parts.append("#swap = :no_swap")
                expression_values[":no_swap"] = {}
            elif dropped:
                expression_names["#swap"] = "ai_swap"
                for index, section_id in enumerate(dropped):
                    expression_names[f"#sw{index}"] = section_id
                    remove_parts.append(f"#swap.#sw{index}")

        if status is not None:
            update_parts.append("#st = :status")
            expression_values[":status"] = status
            expression_names["#st"] = "status"
        else:
            # Auto-update status based on content if not explicitly provided
            try:
                if current_item is None:
                    raise ValueError("current draft unavailable")
                current_sections = sections if sections is not None else current_item.get("sections", {})
                current_project_basics = project_basics if project_basics is not None else current_item.get("project_basics", {})
                current_doc_id = document_identifier if document_identifier is not None else current_item.get("document_identifier")
                
                # Determine status based on content
                if current_doc_id and not current_project_basics:
                    auto_status = "project_basics"
                elif current_project_basics and not current_sections:
                    auto_status = "questionnaire"
                elif current_sections:
                    auto_status = "editing_sections"
                else:
                    auto_status = current_item.get("status", "project_basics")
                
                update_parts.append("#st = :status")
                expression_values[":status"] = auto_status
                expression_names["#st"] = "status"
            except:
                # If we can't get current item, default to project_basics
                update_parts.append("#st = :status")
                expression_values[":status"] = "project_basics"
                expression_names["#st"] = "status"
            
        # Always update last_modified
        update_parts.append("#lm = :last_modified")
        expression_values[":last_modified"] = last_modified or _now_iso()
        expression_names["#lm"] = "last_modified"

        # if_not_exists covers rows written before rev existed.
        update_parts.append("#rev = if_not_exists(#rev, :rev_zero) + :rev_one")
        expression_values[":rev_zero"] = 0
        expression_values[":rev_one"] = 1
        expression_names["#rev"] = "rev"

        update_kwargs = {}
        if expected_rev is not None:
            update_kwargs["ConditionExpression"] = "attribute_not_exists(#rev) OR #rev = :expected_rev"
            expression_values[":expected_rev"] = expected_rev

        # Update the item in DynamoDB
        response = table.update_item(
            Key={"user_id": user_id, "session_id": session_id},
            UpdateExpression="set " + ", ".join(update_parts) + (" remove " + ", ".join(remove_parts) if remove_parts else ""),
            ExpressionAttributeValues=expression_values,
            ExpressionAttributeNames=expression_names,
            ReturnValues="ALL_NEW",
            **update_kwargs
        )

        # Return the complete updated item
        updated_item = response.get("Attributes", {})
        response_item = {
            "sessionId": session_id,
            "userId": user_id,
            "title": updated_item.get("title", ""),
            "documentIdentifier": updated_item.get("document_identifier", ""),
            "sections": updated_item.get("sections", {}),
            "sectionOrder": updated_item.get("section_order"),
            "projectBasics": updated_item.get("project_basics", {}),
            "questionnaire": updated_item.get("questionnaire", {}),
            "additionalInfo": updated_item.get("additional_info", ""),
            "uploadedFiles": updated_item.get("uploaded_files", []),
            "documentKeys": updated_item.get("document_keys"),
            "lastModified": updated_item.get("last_modified", ""),
            "status": updated_item.get("status", "project_basics"),
            "reachedSteps": sorted(updated_item.get("reached_steps") or []),
            "rev": updated_item.get("rev"),
            "aiSwap": _ai_swap_view(updated_item),
            "itemBytes": _item_bytes(updated_item),
            "itemLimitBytes": ITEM_LIMIT_BYTES,
        }

        return _json_response(200, response_item)
    except ClientError as error:
        error_code = error.response['Error']['Code']
        too_large = _is_too_large(error)
        print(f"update_draft failed: {error_code} conflict={error_code == 'ConditionalCheckFailedException'} too_large={too_large}")
        if too_large:
            return _too_large_response()
        if error_code == "ConditionalCheckFailedException":
            current = {}
            try:
                current = table.get_item(Key={"user_id": user_id, "session_id": session_id}).get("Item", {})
            except ClientError as read_error:
                print(f"Conflict read-back failed: {read_error}")
            return _conflict_response(current)
        if error_code == "ResourceNotFoundException":
            return {
                'statusCode': 404,
                'headers': {'Access-Control-Allow-Origin': '*'},
                'error': str(error),
                'body': f"No record found with session id: {session_id}"
            }
        else:
            return {
                'statusCode': 500,
                'headers': {'Access-Control-Allow-Origin': '*'},
                'error': str(error),
                'body': 'Failed to update the draft due to a database error.'
            }
    except Exception as general_error:
        print(f"update_draft failed: {type(general_error).__name__}: {general_error}")
        # Return a generic error response for unexpected errors
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'error': str(general_error),
            'body': 'An unexpected error occurred while updating the draft.'
        }

def mark_step_reached(session_id, user_id, reached_step):
    """Leaves `rev` alone (a bump makes the next save a spurious 409) and `last_modified` alone (index sort key)."""
    try:
        table.update_item(
            Key={"user_id": user_id, "session_id": session_id},
            UpdateExpression="ADD #rs :steps",
            ConditionExpression="attribute_exists(session_id)",
            ExpressionAttributeNames={"#rs": "reached_steps"},
            ExpressionAttributeValues={":steps": {reached_step}},
        )
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return _json_response(404, {"error": "Application not found"})
        print(f"Caught error: could not mark step reached - {error}")
        return _json_response(500, {"error": "could not record reached step"})
    return _json_response(200, {"reachedStep": reached_step})


def delete_draft_versions(session_id, user_id):
    """Drop every version row for a draft. Snapshots carry contact names, emails
    and organisation data, so they cannot outlive the draft."""
    if not _version_table:
        return 0

    deleted = 0
    key = dv.draft_key(user_id, session_id)
    try:
        start_key = None
        while True:
            query_kwargs = {
                'KeyConditionExpression': Key('draft_key').eq(key),
                'ProjectionExpression': '#r',
                'ExpressionAttributeNames': {'#r': 'rev'},
            }
            if start_key:
                query_kwargs['ExclusiveStartKey'] = start_key
            response = _version_table.query(**query_kwargs)
            items = response.get('Items', [])
            if items:
                with _version_table.batch_writer() as batch:
                    for item in items:
                        batch.delete_item(Key={'draft_key': key, 'rev': item['rev']})
                        deleted += 1
            start_key = response.get('LastEvaluatedKey')
            if not start_key:
                break
    except Exception as error:  # noqa: BLE001 - the draft is gone; the version writer's REMOVE handling retries this
        print(f"delete_draft_versions failed after {deleted} rows: {type(error).__name__}: {error}")
    return deleted


# Define a function to delete a draft from the DynamoDB table
def delete_draft(session_id, user_id):
    try:
        # Attempt to delete an item from the DynamoDB table based on the provided session_id and user_id.
        table.delete_item(Key={"user_id": user_id, "session_id": session_id})
        delete_draft_versions(session_id, user_id)

        # If no exceptions are raised, return a response indicating that the deletion was successful.
        return {
            'statusCode': 200,
            'headers': {
                'Access-Control-Allow-Origin': '*',
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'id': session_id,
                'deleted': True,
                'message': 'Draft deleted successfully'
            })
        }
    except ClientError as error:
        print("Caught error: DynamoDB error - could not delete draft")
        # Handle specific DynamoDB client errors. If the item cannot be found or another error occurs, return the appropriate message.
        error_code = error.response['Error']['Code']
        if error_code == "ResourceNotFoundException":
            return {
                'statusCode': 404,
                'headers': {
                    'Access-Control-Allow-Origin': '*',
                    'Content-Type': 'application/json'
                },
                'body': json.dumps({
                    'id': session_id,
                    'deleted': False,
                    'message': f"No record found with session id: {session_id}"
                })
            }
        else:
            return {
                'statusCode': 500,
                'headers': {
                    'Access-Control-Allow-Origin': '*',
                    'Content-Type': 'application/json'
                },
                'body': json.dumps({
                    'id': session_id,
                    'deleted': False,
                    'message': f"Error occurred: {error}"
                })
            }

# Define a function to delete all drafts for a user from the DynamoDB table
def delete_user_drafts(user_id):
    try:
        listing = list_drafts_by_user_id(user_id, limit=200)
        drafts = json.loads(listing['body']) if isinstance(listing.get('body'), str) else listing.get('body') or []
        ret_value = []

        for draft in drafts:
            session_id = draft.get("sessionId")
            if not session_id:
                continue
            result = delete_draft(session_id, user_id)
            deleted = json.loads(result['body']).get('deleted', False)
            ret_value.append({"id": session_id, "deleted": deleted})

        # Return a list of dictionaries, each containing the session ID and deletion result.
        return ret_value

    except Exception as error:
        # Handle any unexpected errors that might occur during the process.
        # Return a list containing a single dictionary with an error message.
        return [{"error": str(error)}]

# Define a function to list drafts by user ID from the DynamoDB table
def list_drafts_by_user_id(user_id, document_identifier=None, limit=15):
    items = []  # Initialize an empty list to store the fetched draft items

    try:
        last_evaluated_key = None  # Initialize the key to control the pagination loop

        # Keep fetching until we have 15 items or there are no more items to fetch
        while len(items) < limit:
            query_params = {
                'IndexName': 'LastModifiedIndex',
                'ProjectionExpression': '#sid, #ttl, #doc_id, #st, #lm',
                'ExpressionAttributeNames': {
                    '#sid': 'session_id',
                    '#ttl': 'title',
                    '#doc_id': 'document_identifier',
                    '#st': 'status',
                    '#lm': 'last_modified'
                },
                'KeyConditionExpression': Key('user_id').eq(user_id),
                'ScanIndexForward': False,
                'Limit': limit - len(items),
            }

            if document_identifier:
                query_params['FilterExpression'] = Attr('document_identifier').eq(document_identifier)

            if last_evaluated_key:
                query_params['ExclusiveStartKey'] = last_evaluated_key

            response = table.query(**query_params)
            items.extend(response.get("Items", []))

            last_evaluated_key = response.get("LastEvaluatedKey")  # Update the pagination key
            if not last_evaluated_key:  # Break the loop if there are no more items to fetch
                break

        # Sort the items by 'last_modified' in descending order to ensure the latest drafts appear first
        sorted_items = sorted(items, key=lambda x: x.get('last_modified', ''), reverse=True)
        sorted_items = list(map(lambda x: {
            "sessionId": x.get("session_id"),
            "title": x.get("title", "").strip(),
            "documentIdentifier": x.get("document_identifier", ""),
            "lastModified": x.get("last_modified", ""),
            "status": x.get("status", "project_basics")
        }, sorted_items))

        # Return the sorted items directly in the body
        return {
            'statusCode': 200,
            'headers': {
                'Access-Control-Allow-Origin': '*',
                'Content-Type': 'application/json'
            },
            'body': json.dumps(sorted_items)
        }

    except ClientError as error:
        print(f"DynamoDB ClientError: {str(error)}")
        error_code = error.response['Error']['Code']
        error_message = error.response['Error']['Message']
        if error_code == "ResourceNotFoundException":
            return {
                'statusCode': 404,
                'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                'body': {"error": f"No record found for user id: {user_id}"}
            }
        elif error_code == "ProvisionedThroughputExceededException":
            return {
                'statusCode': 429,
                'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                'body': {"error": "Request limit exceeded"}
            }
        elif error_code == "ValidationException":
            return {
                'statusCode': 400,
                'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                'body': {"error": f"Invalid input parameters: {error_message}"}
            }
        else:
            return {
                'statusCode': 500,
                'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                'body': {"error": f"Internal server error: {error_code} - {error_message}"}
            }
    except KeyError as key_error:
        print(f"KeyError: {str(key_error)}")
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
            'body': {"error": f"Key error: {str(key_error)}"}
        }
    except Exception as general_error:
        print(f"Unexpected error: {str(general_error)}")
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
            'body': {"error": f"An unexpected error occurred: {str(general_error)}"}
        }

# Version rows are produced by the draft-table stream consumer; see
# shared/draft_versions.py for the rev invariant.

VERSION_META_PROJECTION = ('#r, created_at, #src, #lbl, changed_sections, section_word_counts, total_word_count, '
                           'oversize, section_hashes, restored_from')
VERSION_META_NAMES = {'#r': 'rev', '#src': 'source', '#lbl': 'label'}


def _version_unavailable():
    return _json_response(503, {'error': 'Version history is not configured'})


def list_draft_versions(session_id, user_id, limit=None):
    """Newest first. Without a limit: every labelled row plus the newest unlabelled ones the writer keeps."""
    if not _version_table:
        return _version_unavailable()
    versions, start_key = [], None
    try:
        # A page stops at 1 MB read, which a few large rows reach before `Limit` does.
        while limit is None or len(versions) < limit:
            query = {
                'KeyConditionExpression': Key('draft_key').eq(dv.draft_key(user_id, session_id)),
                'ProjectionExpression': VERSION_META_PROJECTION,
                'ExpressionAttributeNames': VERSION_META_NAMES,
                'ScanIndexForward': False,
            }
            if limit is not None:
                query['Limit'] = limit - len(versions)
            if start_key:
                query['ExclusiveStartKey'] = start_key
            response = _version_table.query(**query)
            versions.extend(response.get('Items', []))
            start_key = response.get('LastEvaluatedKey')
            if not start_key:
                break
        if limit is None:
            unlabeled = 0
            kept = []
            for version in versions:
                if version.get('label'):
                    kept.append(version)
                elif unlabeled < dv.MAX_UNLABELED_VERSIONS:
                    kept.append(version)
                    unlabeled += 1
            versions = kept
        return _json_response(200, {'versions': versions})
    except ClientError as error:
        print(f"Caught error: could not list draft versions - {error}")
        return _json_response(500, {'error': 'Failed to list versions'})


def get_draft_version(session_id, user_id, rev):
    if not _version_table:
        return _version_unavailable()
    try:
        item = _version_table.get_item(
            Key={'draft_key': dv.draft_key(user_id, session_id), 'rev': int(rev)}
        ).get('Item')
    except ClientError as error:
        print(f"Caught error: could not get draft version - {error}")
        return _json_response(500, {'error': 'Failed to read this version'})

    if not item:
        return _json_response(404, {'error': f'No version {rev} for session {session_id}'})

    payload = {
        'rev': item.get('rev'),
        'created_at': item.get('created_at'),
        'source': item.get('source'),
        'label': item.get('label'),
        'changed_sections': item.get('changed_sections', []),
        'oversize': bool(item.get('oversize')),
        'content': None,
    }
    if not payload['oversize'] and item.get('body_gz') is not None:
        try:
            payload['content'] = dv.decompress_body(item['body_gz'])
        except (OSError, ValueError) as error:
            print(f"Corrupt version body for rev {rev}: {error}")
            payload['oversize'] = True

    return _json_response(200, payload)


def _restore_write(current, snapshot, sections_only):
    """The update_draft arguments that put `snapshot` back over `current`, or a refusal response."""
    # Either side may predate section ids; both are read keyed by id against each other's order.
    current_sections, current_order = ds.normalize_item(current, snapshot.get('section_order'))
    snapshot_sections, snapshot_order = ds.normalize_item(snapshot, current_order)
    names = {ref['id']: ref['name'] for ref in [*snapshot_order, *current_order]}

    if sections_only:
        # A section stored as empty is not a restore candidate: writing it back
        # erases the user's text under the guise of recovering it.
        wanted = ds.resolve_ids(sections_only, [*current_order, *snapshot_order])
        restored = [section_id for section_id in wanted if snapshot_sections.get(section_id)]
        if not restored:
            named = ', '.join(f'"{names.get(section_id, section_id)}"' for section_id in wanted)
            return _json_response(422, {
                'error': 'section_not_in_version',
                'message': (
                    f'This version has no saved text for {named}, so there is nothing to '
                    'restore. Choose a version created after that section was written.'
                ),
            }), None

        merged = dict(current_sections)
        for section_id in restored:
            merged[section_id] = snapshot_sections[section_id]
        return {
            'sections': merged,
            'section_order': ds.merge_orders(current_order, snapshot_order),
        }, restored

    # Restoring a snapshot taken before any narrative existed would erase the
    # whole draft, which is never what "restore" is asked to mean.
    if any(current_sections.values()) and not any(snapshot_sections.values()):
        return _json_response(422, {
            'error': 'empty_version',
            'message': (
                'This version was saved before any section text existed, so restoring '
                'it would erase every section of your application. Choose a version that has '
                'content.'
            ),
        }), None

    restored = sorted(section_id for section_id, text in snapshot_sections.items() if text)
    return {
        'sections': snapshot_sections,
        'section_order': snapshot_order,
        'title': snapshot.get('title'),
        'project_basics': snapshot.get('project_basics'),
        'questionnaire': snapshot.get('questionnaire'),
        'additional_info': snapshot.get('additional_info'),
        'uploaded_files': snapshot.get('uploaded_files'),
    }, restored


def _ensure_version_row(user_id, session_id, current, current_rev):
    """The text a restore overwrites must be restorable, whether or not the stream has (or still has) its row."""
    row = dv.build_version_item(
        user_id=user_id,
        session_id=session_id,
        rev=current_rev,
        content=dv.snapshot_content(current),
        created_at=_now_iso(),
        source='pre_restore',
        changed=[],
        ttl=int(datetime.now(timezone.utc).timestamp()) + dv.UNLABELED_TTL_SECONDS,
    )
    try:
        _version_table.put_item(Item=row, ConditionExpression='attribute_not_exists(#r)',
                                ExpressionAttributeNames={'#r': 'rev'})
    except ClientError as error:
        if error.response['Error']['Code'] != 'ConditionalCheckFailedException':
            raise


def restore_draft_version(session_id, user_id, rev, sections_only=None, expected_rev=None):
    """Write a past snapshot back onto the draft. This is an ordinary draft
    write, so it gets its own version row, and the state it replaced is made a
    row first — a restore is itself undoable in both directions."""
    if not _version_table:
        return _version_unavailable()

    try:
        version = _version_table.get_item(
            Key={'draft_key': dv.draft_key(user_id, session_id), 'rev': int(rev)},
            ConsistentRead=True,
        ).get('Item')
    except ClientError as error:
        print(f"Caught error: could not read version for restore - {error}")
        return _json_response(500, {'error': 'Failed to read this version'})

    if not version:
        return _json_response(404, {'error': f'No version {rev} for session {session_id}'})
    if version.get('oversize') or version.get('body_gz') is None:
        return _json_response(422, {
            'error': 'oversize',
            'message': 'This version was too large to store and cannot be restored.'
        })

    try:
        snapshot = dv.decompress_body(version['body_gz'])
    except (OSError, ValueError) as error:
        print(f"Corrupt version body for rev {rev}: {error}")
        return _json_response(422, {'error': 'Stored version could not be read'})

    # Without a client rev, a write that lands between the read and the restore is retried over once.
    for _ in range(1 if expected_rev is not None else 2):
        try:
            current = table.get_item(Key={"user_id": user_id, "session_id": session_id},
                                     ConsistentRead=True).get("Item")
        except ClientError as error:
            print(f"Caught error: could not read draft for restore - {error}")
            return _json_response(500, {'error': 'Failed to read application'})
        if not current:
            return _json_response(404, {'error': f'No record found with session id: {session_id}'})

        current_rev = int(current.get('rev') or 0)
        if expected_rev is not None and int(expected_rev) != current_rev:
            return _conflict_response(current)

        write, restored = _restore_write(current, snapshot, sections_only)
        if restored is None:
            return write

        try:
            _ensure_version_row(user_id, session_id, current, current_rev)
        except ClientError as error:
            print(f"Caught error: could not keep the current text before restoring - {error}")
            return _json_response(500, {'error': 'Failed to save the current version before restoring'})

        result = update_draft(
            session_id=session_id,
            user_id=user_id,
            status=current.get('status'),
            expected_rev=current_rev,
            last_write_source='restore',
            current_item=current,
            restored_from=int(rev),
            **write,
        )
        if result.get('statusCode') != 409:
            break

    if result.get('statusCode') != 200:
        return result

    body = json.loads(result['body'])
    body['restoredFrom'] = int(rev)
    body['restoredSections'] = restored
    return _json_response(200, body)


def swap_ai_text(session_id, user_id, section_id, expected_rev):
    """Flip one section between the AI's text and the text it replaced."""
    key = {"user_id": user_id, "session_id": session_id}
    try:
        current = table.get_item(Key=key, ConsistentRead=True).get("Item")
    except ClientError as error:
        print(f"Caught error: could not read draft for AI swap - {error}")
        return _json_response(500, {'error': 'Failed to read application'})
    if not current:
        return _json_response(404, {'error': f'No record found with session id: {session_id}'})

    current_rev = int(current.get('rev') or 0)
    if int(expected_rev) != current_rev:
        return _conflict_response(current)

    slot = (current.get('ai_swap') or {}).get(section_id)
    text = (current.get('sections') or {}).get(section_id)
    if not slot or slot.get('other_gz') is None or _text_hash(text) != slot.get('current_hash'):
        return _json_response(409, {
            'error': 'ai_text_changed',
            'message': 'This section has changed since the AI wrote it, so it cannot be switched back.',
        })

    blob = slot['other_gz']
    other = gzip.decompress(bytes(blob.value if hasattr(blob, 'value') else blob)).decode('utf-8')
    showing = 'before' if slot.get('showing') == 'ai' else 'ai'
    saved_at = dict(current.get('section_saved_at') or {})
    saved_at[section_id] = _now_iso()
    try:
        response = table.update_item(
            Key=key,
            UpdateExpression=(
                'SET #sec.#id = :text, #swap.#id = :slot, #ssa = :saved_at, #lws = :lws, #lm = :lm, '
                '#rev = if_not_exists(#rev, :zero) + :one REMOVE #lrf'
            ),
            ConditionExpression='attribute_not_exists(#rev) OR #rev = :rev',
            ExpressionAttributeNames={
                '#sec': 'sections', '#id': section_id, '#swap': 'ai_swap', '#ssa': 'section_saved_at',
                '#lws': 'last_write_source', '#lm': 'last_modified', '#rev': 'rev', '#lrf': 'last_restored_from',
            },
            ExpressionAttributeValues={
                ':text': other,
                ':slot': {
                    'other_gz': gzip.compress(text.encode('utf-8')),
                    'current_hash': _text_hash(other),
                    'showing': showing,
                },
                ':saved_at': saved_at,
                ':lws': 'ai_undo' if showing == 'before' else 'ai_redo',
                ':lm': _now_iso(),
                ':zero': 0,
                ':one': 1,
                ':rev': current_rev,
            },
            ReturnValues='ALL_NEW',
        )
    except ClientError as error:
        code = error.response['Error']['Code']
        print(f"swap_ai_text failed: {code}")
        if code == 'ConditionalCheckFailedException':
            try:
                latest = table.get_item(Key=key, ConsistentRead=True).get('Item') or {}
            except ClientError:
                latest = {}
            return _conflict_response(latest)
        if _is_too_large(error):
            return _too_large_response()
        return _json_response(500, {'error': 'Failed to switch the text'})

    updated = response.get('Attributes', {})
    return _json_response(200, {
        'draft': _client_draft(updated),
        'rev': updated.get('rev'),
        'aiSwap': _ai_swap_view(updated),
    })


def label_draft_version(session_id, user_id, rev, label):
    """Name a version. Labeled rows drop their TTL and are never pruned."""
    if not _version_table:
        return _version_unavailable()

    key = {'draft_key': dv.draft_key(user_id, session_id), 'rev': int(rev)}
    try:
        if label:
            _version_table.update_item(
                Key=key,
                UpdateExpression='SET #lbl = :lbl REMOVE #ttl',
                ConditionExpression='attribute_exists(draft_key)',
                ExpressionAttributeNames={'#lbl': 'label', '#ttl': 'ttl'},
                ExpressionAttributeValues={':lbl': label},
            )
        else:
            _version_table.update_item(
                Key=key,
                UpdateExpression='SET #ttl = :ttl REMOVE #lbl',
                ConditionExpression='attribute_exists(draft_key)',
                ExpressionAttributeNames={'#lbl': 'label', '#ttl': 'ttl'},
                ExpressionAttributeValues={
                    ':ttl': int(datetime.now(timezone.utc).timestamp()) + dv.UNLABELED_TTL_SECONDS
                },
            )
    except ClientError as error:
        if error.response['Error']['Code'] == 'ConditionalCheckFailedException':
            return _json_response(404, {'error': f'No version {rev} for session {session_id}'})
        print(f"Caught error: could not label draft version - {error}")
        return _json_response(500, {'error': 'Failed to label this version'})

    return _json_response(200, {'rev': int(rev), 'label': label or None})


def create_draft_version(session_id, user_id, label=None):
    """Snapshot the draft as it stands now, for an explicit "Save version".
    Written under the draft's current rev, the same slot the stream consumer will
    later fill with this same content, so whichever lands first wins."""
    if not _version_table:
        return _version_unavailable()

    try:
        item = table.get_item(Key={"user_id": user_id, "session_id": session_id}, ConsistentRead=True).get("Item")
    except ClientError as error:
        print(f"Caught error: could not read draft for snapshot - {error}")
        return _json_response(500, {'error': 'Failed to read application'})

    if not item:
        return _json_response(404, {'error': f'No record found with session id: {session_id}'})

    rev = int(item.get('rev') or 0)
    content = dv.snapshot_content(item)
    row = dv.build_version_item(
        user_id=user_id,
        session_id=session_id,
        rev=rev,
        content=content,
        created_at=_now_iso(),
        source='manual_snapshot',
        label=label,
        changed=[],
        ttl=int(datetime.now(timezone.utc).timestamp()) + dv.UNLABELED_TTL_SECONDS,
    )

    try:
        _version_table.put_item(Item=row, ConditionExpression='attribute_not_exists(#r)',
                                ExpressionAttributeNames={'#r': 'rev'})
    except ClientError as error:
        if error.response['Error']['Code'] != 'ConditionalCheckFailedException':
            print(f"Caught error: could not snapshot draft - {error}")
            return _json_response(500, {'error': 'Failed to save version'})
        if label:
            return label_draft_version(session_id, user_id, rev, label)
        # Saving without a name must not strip a name the row already has.
        try:
            existing = _version_table.get_item(
                Key={'draft_key': dv.draft_key(user_id, session_id), 'rev': rev},
                ProjectionExpression='#lbl, oversize',
                ExpressionAttributeNames={'#lbl': 'label'},
                ConsistentRead=True,
            ).get('Item') or {}
        except ClientError as read_error:
            print(f"Caught error: could not read the existing version - {read_error}")
            existing = {}
        return _json_response(200, {'rev': rev, 'label': existing.get('label'), 'oversize': bool(existing.get('oversize'))})

    return _json_response(200, {'rev': rev, 'label': label or None, 'oversize': bool(row.get('oversize'))})


# Main Lambda handler function
def lambda_handler(event, context):
    try:
        request_context = event.get('requestContext') or {}
        is_apigw_invocation = bool(request_context)
        authenticated_user_id = None
        caller_state = None
        document_owner = None
        if is_apigw_invocation:
            try:
                claims = request_context['authorizer']['jwt']['claims']
                authenticated_user_id = claims['sub']
                caller_state = effective_state_code(claims.get('custom:state'))
                document_owner = claims.get('cognito:username') or claims.get('username') or authenticated_user_id
            except (KeyError, TypeError):
                return {
                    'statusCode': 401,
                    'headers': {'Access-Control-Allow-Origin': '*'},
                    'body': json.dumps({'error': 'Unauthorized: missing JWT claims'})
                }

            if isinstance(event.get('body'), str):
                try:
                    body_data = json.loads(event['body'])
                except json.JSONDecodeError:
                    body_data = {}
            else:
                body_data = dict(event.get('body') or {})
            body_data['user_id'] = authenticated_user_id
            event = {**event, 'body': body_data}

        # Parse and validate request using Pydantic
        request = parse_lambda_event_body(event, DraftOperationRequest)

        # Extract validated fields
        operation = request.operation
        user_id = authenticated_user_id if is_apigw_invocation else request.user_id
        session_id = request.session_id
        sections = request.sections
        section_order = request.section_order
        title = request.title
        document_identifier = request.document_identifier
        project_basics = request.project_basics
        questionnaire = request.questionnaire
        last_modified = request.last_modified
        status = request.status
        additional_info = request.additional_info
        uploaded_files = request.uploaded_files
        document_keys = _own_document_keys(request.document_keys, document_owner or user_id)
        expected_rev = request.expected_rev
        last_write_source = request.last_write_source
        reached_step = request.reached_step

        # Route to appropriate operation handler
        if operation == 'add_draft':
            new_title = title or f"Draft on {_now_iso()}"
            result = add_draft(session_id, user_id, sections, new_title, document_identifier, project_basics, questionnaire, last_modified, status, additional_info, uploaded_files, last_write_source, reached_step, section_order, document_keys)
            # Creating a draft is both a draft-created event and "pursuing" its grant.
            record_event('draft_created', user_id, caller_state, document_identifier)
            if document_identifier:
                record_event('nofo_pursue', user_id, caller_state, document_identifier)
            return result
        elif operation == 'get_draft':
            return get_draft(session_id, user_id)
        elif operation == 'update_draft':
            # Reaching 'submitted' completes the application (funnel terminal). Everything short of
            # that, once stale, is an abandonment — the funnel is derived from DraftTable statuses.
            if status == 'submitted':
                record_event('draft_completed', user_id, caller_state, document_identifier)
            return update_draft(
                session_id=session_id,
                user_id=user_id,
                sections=sections,
                section_order=section_order,
                title=title,
                document_identifier=document_identifier,
                project_basics=project_basics,
                questionnaire=questionnaire,
                last_modified=last_modified,
                status=status,
                additional_info=additional_info,
                uploaded_files=uploaded_files,
                document_keys=document_keys,
                expected_rev=expected_rev,
                last_write_source=last_write_source
            )
        elif operation == 'mark_step_reached':
            return mark_step_reached(session_id, user_id, reached_step)
        elif operation == 'list_draft_versions':
            return list_draft_versions(session_id, user_id, request.limit)
        elif operation == 'get_draft_version':
            return get_draft_version(session_id, user_id, request.rev)
        elif operation == 'restore_draft_version':
            result = restore_draft_version(session_id, user_id, request.rev, request.sections_only, expected_rev)
            if result.get('statusCode') == 200:
                record_event('draft_version_restored', user_id, caller_state, document_identifier)
            return result
        elif operation == 'swap_ai_text':
            return swap_ai_text(session_id, user_id, request.section_id, expected_rev)
        elif operation == 'label_draft_version':
            return label_draft_version(session_id, user_id, request.rev, request.label)
        elif operation == 'create_draft_version':
            return create_draft_version(session_id, user_id, request.label)
        elif operation == 'list_drafts_by_user_id':
            # Convert undefined to None for document_identifier
            doc_id = None if document_identifier == 'undefined' else document_identifier
            return list_drafts_by_user_id(user_id, document_identifier=doc_id)
        elif operation == 'list_all_drafts_by_user_id':
            # Convert undefined to None for document_identifier
            doc_id = None if document_identifier == 'undefined' else document_identifier
            return list_drafts_by_user_id(user_id, document_identifier=doc_id, limit=100)
        elif operation == 'delete_draft':
            return delete_draft(session_id, user_id)
        elif operation == 'delete_user_drafts':
            return delete_user_drafts(user_id)
        else:
            return {
                'statusCode': 400,
                'headers': {'Access-Control-Allow-Origin': '*'},
                'body': json.dumps(f'Operation not found/allowed! Operation Sent: {operation}')
            }
    except ValidationError as e:
        # A model-level validator reports loc=(), and an unguarded err['loc'][0] made that a 500.
        error_messages = [
            f"{err['loc'][0] if err.get('loc') else 'request'}: {err['msg']}" for err in e.errors()
        ]
        return {
            'statusCode': 400,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'body': json.dumps({
                'error': 'Validation error',
                'details': error_messages
            })
        }
    except ValueError as e:
        # Handle custom validation errors
        return {
            'statusCode': 400,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'body': json.dumps({'error': str(e)})
        }
    except json.JSONDecodeError:
        return {
            'statusCode': 400,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'body': json.dumps('Invalid JSON in request body')
        }
    except Exception as e:
        print(f"Unexpected error: {str(e)}")
        return {
            'statusCode': 500,
            'headers': {'Access-Control-Allow-Origin': '*'},
            'body': json.dumps('An unexpected error occurred')
        }