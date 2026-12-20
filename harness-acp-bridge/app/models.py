from __future__ import annotations

from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field, field_validator, model_validator


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class TaskStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    WAITING_PERMISSION = "waiting_permission"
    VALIDATING = "validating"
    REPAIRING = "repairing"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class TaskType(StrEnum):
    FILE_CREATE = "file_create"
    FILE_EDIT = "file_edit"
    DOCUMENT_EDIT = "document_edit"
    DOCX = "docx"
    XLSX = "xlsx"
    PDF = "pdf"
    CODE = "code"
    GENERIC = "generic"


class AcceptanceKind(StrEnum):
    EXISTS = "exists"
    NON_EMPTY = "non_empty"
    EXACT_TEXT = "exact_text"
    CONTAINS = "contains"
    CONTAINS_ALL = "contains_all"
    DOCX_OPEN = "docx_open"
    DOCX_CONTAINS = "docx_contains"
    DOCX_TITLE = "docx_title"
    XLSX_OPEN = "xlsx_open"
    PDF_OPEN = "pdf_open"
    COMMAND = "command"


class OutputSpec(BaseModel):
    path: str

    @field_validator("path")
    @classmethod
    def path_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("output path must not be blank")
        return value


class AcceptanceCriterion(BaseModel):
    kind: AcceptanceKind
    path: str | None = None
    value: str | list[str] | None = None
    command: list[str] | None = None
    timeout_seconds: float = Field(default=120.0, gt=0, le=3600)

    @model_validator(mode="after")
    def validate_kind_fields(self) -> AcceptanceCriterion:
        if self.kind == AcceptanceKind.COMMAND:
            if not self.command:
                raise ValueError("command acceptance requires a non-empty argv list")
        elif not self.path:
            raise ValueError(f"{self.kind} acceptance requires path")
        if self.kind in {
            AcceptanceKind.EXACT_TEXT,
            AcceptanceKind.CONTAINS,
            AcceptanceKind.DOCX_CONTAINS,
            AcceptanceKind.DOCX_TITLE,
        } and not isinstance(self.value, str):
            raise ValueError(f"{self.kind} acceptance requires a string value")
        if self.kind == AcceptanceKind.CONTAINS_ALL and not (
            isinstance(self.value, list)
            and all(isinstance(item, str) for item in self.value)
        ):
            raise ValueError("contains_all acceptance requires a string list value")
        return self


class TaskSpec(BaseModel):
    task_id: str
    project_id: str
    task_type: TaskType = TaskType.GENERIC
    objective: str
    workspace: str
    instruction: str | None = None
    inputs: list[str] = Field(default_factory=list)
    outputs: list[OutputSpec] = Field(default_factory=list)
    requirements: list[str] = Field(default_factory=list)
    acceptance: list[AcceptanceCriterion] = Field(default_factory=list)
    continue_session: bool = True
    max_retries: int = Field(default=3, ge=0, le=10)

    @model_validator(mode="after")
    def requires_evidence(self) -> TaskSpec:
        if not self.outputs and not self.acceptance:
            raise ValueError(
                "TaskSpec requires outputs or acceptance criteria; no evidence means no completion"
            )
        return self

    @field_validator("task_id", "project_id", "objective")
    @classmethod
    def required_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("field must not be blank")
        return value

    @field_validator("workspace")
    @classmethod
    def absolute_existing_workspace(cls, value: str) -> str:
        path = Path(value).expanduser()
        if not path.is_absolute():
            raise ValueError("workspace must be an absolute path")
        if not path.exists() or not path.is_dir():
            raise ValueError("workspace must be an existing directory")
        return str(path.resolve())


class ValidationCheck(BaseModel):
    criterion: str
    passed: bool
    message: str
    evidence: dict[str, Any] = Field(default_factory=dict)


class ValidationResult(BaseModel):
    passed: bool
    checks: list[ValidationCheck]
    validated_at: str = Field(default_factory=utc_now_iso)

    @property
    def failures(self) -> list[str]:
        return [check.message for check in self.checks if not check.passed]


class PromptResult(BaseModel):
    session_id: str
    stop_reason: str
    assistant_text: str = ""
    events: list[dict[str, Any]] = Field(default_factory=list)


class CommandReceipt(BaseModel):
    """Canonical DSH foreground command result carried by ACP rawOutput."""

    schema_version: int = Field(alias="schemaVersion", default=1)
    agent: str = "deepseek-harness"
    tool_call_id: str = Field(alias="toolCallId")
    tool: str
    command: str
    cwd: str
    exit_code: int | None = Field(alias="exitCode")
    signal: str | None = None
    timed_out: bool = Field(alias="timedOut")
    aborted: bool
    timeout_ms: int | float = Field(alias="timeoutMs")
    stdout: dict[str, Any]
    stderr: dict[str, Any]


class TaskResult(BaseModel):
    task_id: str
    project_id: str
    status: TaskStatus
    session_id: str | None = None
    artifacts: list[str] = Field(default_factory=list)
    validation: ValidationResult | None = None
    attempts: int = 0
    repair_count: int = 0
    assistant_text: str = ""
    command_receipts: list[CommandReceipt] = Field(default_factory=list)
    error: str | None = None
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)


class SessionRecord(BaseModel):
    project_id: str
    session_id: str
    cwd: str
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)


class BridgeTaskRequest(BaseModel):
    project_id: str
    instruction: str
    cwd: str
    outputs: list[str] = Field(default_factory=list)
    acceptance: list[AcceptanceCriterion] = Field(default_factory=list)
    requirements: list[str] = Field(default_factory=list)
    task_type: TaskType = TaskType.GENERIC
    continue_session: bool = True
    task_id: str | None = None
    max_retries: int = Field(default=3, ge=0, le=10)


class SessionRequest(BaseModel):
    project_id: str
    cwd: str
    continue_session: bool = True


class DirectPromptRequest(BaseModel):
    prompt: str
    timeout_seconds: float = Field(default=300.0, gt=0, le=3600)
