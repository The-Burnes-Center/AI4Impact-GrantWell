"""Request models shared by the draft and session Lambdas."""

import json
from pydantic import BaseModel, Field, model_validator
from typing import Optional, Dict, List, Any, ClassVar, Literal


class DraftOperationRequest(BaseModel):
    """Request model for draft operations."""
    operation: Literal[
        'add_draft',
        'get_draft',
        'update_draft',
        'list_drafts_by_user_id',
        'list_all_drafts_by_user_id',
        'delete_draft',
        'delete_user_drafts',
        'list_draft_versions',
        'get_draft_version',
        'restore_draft_version',
        'label_draft_version',
        'create_draft_version',
        'mark_step_reached',
        'swap_ai_text'
    ] = Field(..., description="The operation to perform")
    user_id: str = Field(..., min_length=1, description="User identifier")
    session_id: Optional[str] = Field(None, description="Session identifier")
    # These default to None, not {}, so an update that omits a field leaves the
    # stored value alone; an explicit {} still clears it.
    sections: Optional[Dict[str, Any]] = Field(None, description="Draft sections, keyed by section id")
    section_order: Optional[List[Dict[str, Any]]] = Field(None, description="Sections in order, as [{id, name}]")
    title: Optional[str] = Field(None, description="Draft title")
    document_identifier: Optional[str] = Field(None, description="Document identifier")
    project_basics: Optional[Dict[str, Any]] = Field(None, description="Project basics")
    questionnaire: Optional[Dict[str, Any]] = Field(None, description="Questionnaire responses")
    additional_info: Optional[str] = Field(None, description="Free-text extra context supplied by the applicant")
    uploaded_files: Optional[List[Dict[str, Any]]] = Field(None, description="Metadata for supporting documents")
    document_keys: Optional[List[str]] = Field(None, max_length=100, description="Library document keys the AI reads for this application")
    last_modified: Optional[str] = Field(None, description="Last modified timestamp")
    status: Optional[Literal[
        'project_basics',
        'questionnaire',
        'uploading_documents',
        'generating_draft',
        'editing_sections',
        'reviewing',
        'submitted'
    ]] = Field(None, description="Draft status")
    expected_rev: Optional[int] = Field(None, ge=0, description="Expected current revision; makes the update conditional")
    last_write_source: Optional[Literal[
        'autosave',
        'ai_generated',
        'ai_regenerated',
        'manual',
        'restore',
        'status_change',
        'ai_undo',
        'ai_redo'
    ]] = Field(None, description="Attribution for the write, read by the version-writer stream consumer")
    rev: Optional[int] = Field(None, ge=0, description="Version revision to read, restore or label")
    label: Optional[str] = Field(None, max_length=120, description="Human label for a saved version")
    section_id: Optional[str] = Field(None, min_length=1, description="Section whose AI text to swap")
    sections_only: Optional[List[str]] = Field(None, description="Restore just these sections (ids, or names for older clients)")
    reached_step: Optional[Literal[
        'projectBasics',
        'questionnaire',
        'uploadDocuments',
        'sectionEditor',
        'reviewApplication'
    ]] = Field(None, description="Wizard step the user has now reached; recorded as a high-water mark")
    limit: Optional[int] = Field(None, ge=1, le=200, description="Max version rows to return")

    SESSION_ID_OPERATIONS: ClassVar[frozenset] = frozenset({
        'add_draft', 'get_draft', 'update_draft', 'delete_draft',
        'list_draft_versions', 'get_draft_version', 'restore_draft_version',
        'label_draft_version', 'create_draft_version', 'mark_step_reached', 'swap_ai_text',
    })

    REV_OPERATIONS: ClassVar[frozenset] = frozenset({
        'get_draft_version', 'restore_draft_version', 'label_draft_version',
    })

    @model_validator(mode='after')
    def validate_required_fields_for_operation(self):
        """Model-level: a field validator is skipped for an omitted value, which failed as a 500."""
        if self.operation in self.SESSION_ID_OPERATIONS and not self.session_id:
            raise ValueError(f'session_id is required for {self.operation} operation')
        if self.operation in self.REV_OPERATIONS and self.rev is None:
            raise ValueError(f'rev is required for {self.operation} operation')
        if self.operation == 'swap_ai_text' and (not self.section_id or self.expected_rev is None):
            raise ValueError('section_id and expected_rev are required for swap_ai_text operation')
        if self.operation == 'mark_step_reached' and not self.reached_step:
            raise ValueError('reached_step is required for mark_step_reached operation')
        return self


class SessionOperationRequest(BaseModel):
    """Request model for session operations."""
    operation: Literal[
        'add_session',
        'get_session',
        'update_session',
        'list_sessions_by_user_id',
        'list_all_sessions_by_user_id',
        'delete_session',
        'delete_user_sessions',
        'get_document_keys',
        'set_document_keys'
    ] = Field(..., description="The operation to perform")
    user_id: str = Field(..., min_length=1, description="User identifier")
    session_id: Optional[str] = Field(None, description="Session identifier")
    document_keys: Optional[List[str]] = Field(None, max_length=100, description="Library document keys the AI reads in this chat")
    chat_history: Optional[List[Dict[str, Any]]] = Field(None, description="Chat history")
    new_chat_entry: Optional[List[Dict[str, Any]]] = Field(None, description="New chat entry to add")
    title: Optional[str] = Field(None, description="Session title")
    document_identifier: Optional[str] = Field(None, description="Document identifier")
    cursor: Optional[str] = Field(None, pattern=r'^[1-9][0-9]{0,5}$', description="get_session: older_cursor from the previous page")
    limit: Optional[int] = Field(None, ge=1, le=100, description="get_session: turns per page")

    SESSION_ID_OPERATIONS: ClassVar[frozenset] = frozenset({
        'add_session', 'get_session', 'update_session', 'delete_session',
        'get_document_keys', 'set_document_keys',
    })

    @model_validator(mode='after')
    def validate_required_fields_for_operation(self):
        if self.operation in self.SESSION_ID_OPERATIONS and not self.session_id:
            raise ValueError(f'session_id is required for {self.operation} operation')
        if self.operation == 'set_document_keys' and self.document_keys is None:
            raise ValueError('document_keys is required for set_document_keys operation')
        return self


class DeleteS3Request(BaseModel):
    """Request model for deleting S3 objects."""
    KEY: str = Field(..., min_length=1, description="S3 object key")


def parse_lambda_event_body(event: Dict[str, Any], model_class: type[BaseModel]) -> BaseModel:
    """The event body validated against model_class; ValueError when it is missing or not JSON."""
    if 'body' not in event:
        raise ValueError("Event body is missing")

    try:
        body_data = json.loads(event['body']) if isinstance(event['body'], str) else event['body']
        return model_class(**body_data)
    except json.JSONDecodeError as e:
        raise ValueError(f"Invalid JSON in request body: {e}")
