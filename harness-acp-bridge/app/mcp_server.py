from __future__ import annotations

import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations

from .bootstrap import BridgeRuntime, build_runtime
from .models import AcceptanceCriterion, OutputSpec, TaskResult, TaskSpec, TaskType

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CONFIG = PROJECT_ROOT / "config.yaml"

SERVER_INSTRUCTIONS = """Use run_deepseek_task when work should be executed by the local DeepSeek Harness, especially file, code, document, conversion, or verification tasks. Always pass an absolute existing workspace plus explicit outputs and acceptance criteria. A Harness answer is not completion: only status=completed with validation.passed=true is complete. Reuse the same project_id and workspace with continue_session=true for follow-ups. Use get_task for persisted evidence. prompt_session is unvalidated and must never be presented as verified completion. Workspace permissions remain constrained by the Bridge."""

_config_path = Path(os.environ.get("BRIDGE_CONFIG", DEFAULT_CONFIG)).resolve()
_runtime = build_runtime(_config_path)


@asynccontextmanager
async def bridge_lifespan(_server: MCPServer[Any]) -> AsyncIterator[BridgeRuntime]:
    await _runtime.start()
    try:
        yield _runtime
    finally:
        await _runtime.stop()


mcp = MCPServer(
    name="deepseek_harness",
    title="DeepSeek Harness ACP Bridge",
    description=(
        "Execute local workspace tasks through DeepSeek Harness ACP and verify "
        "artifacts before reporting completion."
    ),
    instructions=SERVER_INSTRUCTIONS,
    version="0.2.0",
    lifespan=bridge_lifespan,
    log_level="WARNING",
)


def _new_task_id() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")


def _result_payload(result: TaskResult) -> dict[str, Any]:
    return result.model_dump(mode="json")


def _load_persisted_task(task_id: str) -> TaskResult | None:
    safe_task_id = "".join(
        character if character.isalnum() or character in "-_" else "_"
        for character in task_id
    )
    task_file = _runtime.runner.task_store / safe_task_id / "task.json"
    if not task_file.is_file():
        return None
    payload = json.loads(task_file.read_text(encoding="utf-8"))
    return TaskResult.model_validate(payload["result"])


@mcp.tool(
    annotations=ToolAnnotations(
        title="Run verified DeepSeek task",
        readOnlyHint=False,
        destructiveHint=False,
        idempotentHint=False,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def run_deepseek_task(
    project_id: str,
    instruction: str,
    workspace: str,
    outputs: list[str],
    acceptance: list[AcceptanceCriterion],
    task_type: TaskType = TaskType.GENERIC,
    requirements: list[str] | None = None,
    inputs: list[str] | None = None,
    continue_session: bool = True,
    max_retries: int = 3,
    task_id: str | None = None,
) -> dict[str, Any]:
    """Execute and validate a task in DeepSeek Harness.

    workspace must be an absolute existing directory. outputs and every acceptance
    path are relative to that workspace. Acceptance kinds include exists,
    non_empty, exact_text, contains, contains_all, docx_open, docx_contains,
    docx_title, xlsx_open, pdf_open, and command. A task is completed only when
    all criteria pass; failed validation is automatically repaired in the same
    ACP session up to max_retries times.
    """
    spec = TaskSpec(
        task_id=task_id or _new_task_id(),
        project_id=project_id,
        task_type=task_type,
        objective=instruction,
        instruction=instruction,
        workspace=workspace,
        inputs=inputs or [],
        outputs=[OutputSpec(path=path) for path in outputs],
        requirements=requirements or [],
        acceptance=acceptance,
        continue_session=continue_session,
        max_retries=max_retries,
    )
    return _result_payload(await _runtime.runner.run(spec))


@mcp.tool(
    annotations=ToolAnnotations(
        title="Create or resume Harness session",
        readOnlyHint=False,
        destructiveHint=False,
        idempotentHint=True,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def create_or_resume_session(
    project_id: str,
    workspace: str,
    continue_session: bool = True,
) -> dict[str, Any]:
    """Create or resume the persistent project_id-to-session mapping."""
    record = await _runtime.sessions.get_or_create(
        project_id, workspace, continue_session=continue_session
    )
    return record.model_dump(mode="json")


@mcp.tool(
    annotations=ToolAnnotations(
        title="Send unvalidated Harness prompt",
        readOnlyHint=False,
        destructiveHint=False,
        idempotentHint=False,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def prompt_session(
    session_id: str,
    prompt: str,
    timeout_seconds: float = 300.0,
) -> dict[str, Any]:
    """Send a direct follow-up to a managed session without artifact validation.

    Prefer run_deepseek_task for any task with a verifiable artifact. This tool's
    response is never proof that file or code work completed.
    """
    record = await _runtime.sessions.get_by_session_id(session_id)
    if record is None:
        raise ValueError("session is not managed by this bridge")
    if session_id not in _runtime.client.active_sessions:
        await _runtime.client.resume_session(session_id, record.cwd)
    result = await _runtime.client.send_prompt(
        session_id, prompt, timeout_seconds=timeout_seconds
    )
    return result.model_dump(mode="json")


@mcp.tool(
    annotations=ToolAnnotations(
        title="Cancel active Harness prompt",
        readOnlyHint=False,
        destructiveHint=False,
        idempotentHint=True,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def cancel_session(session_id: str) -> dict[str, str]:
    """Request cancellation for an active Harness session prompt."""
    if session_id not in _runtime.client.active_sessions:
        return {"status": "not_active", "session_id": session_id}
    await _runtime.client.cancel(session_id)
    return {"status": "cancel_requested", "session_id": session_id}


@mcp.tool(
    annotations=ToolAnnotations(
        title="Get task evidence",
        readOnlyHint=True,
        destructiveHint=False,
        idempotentHint=True,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def get_task(task_id: str) -> dict[str, Any]:
    """Return current or persisted task status, artifacts, and validation evidence."""
    result = _runtime.runner.get_result(task_id) or _load_persisted_task(task_id)
    if result is None:
        raise ValueError(f"task not found: {task_id}")
    return _result_payload(result)


@mcp.tool(
    annotations=ToolAnnotations(
        title="Check Bridge health",
        readOnlyHint=True,
        destructiveHint=False,
        idempotentHint=True,
        openWorldHint=False,
    ),
    structured_output=True,
)
async def health() -> dict[str, Any]:
    """Return MCP Bridge and underlying ACP process health."""
    return {
        "status": "ok",
        "config_path": str(_config_path),
        "acp": _runtime.client.health(),
    }


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
