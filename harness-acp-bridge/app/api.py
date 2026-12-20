from __future__ import annotations

import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException

from .bootstrap import build_runtime
from .models import (
    BridgeTaskRequest,
    DirectPromptRequest,
    OutputSpec,
    SessionRequest,
    TaskResult,
    TaskSpec,
)

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CONFIG = PROJECT_ROOT / "config.yaml"
ACP_STARTUP_RETRY_DELAYS = (15, 30, 60)


def create_app(config_path: str | Path | None = None) -> FastAPI:
    resolved_config = Path(
        config_path or os.environ.get("BRIDGE_CONFIG", DEFAULT_CONFIG)
    ).resolve()
    runtime = build_runtime(resolved_config)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        await runtime.start(acp_retry_delays=ACP_STARTUP_RETRY_DELAYS)
        app.state.runtime = runtime
        try:
            yield
        finally:
            await runtime.stop()

    app = FastAPI(
        title="DeepSeek Harness ACP Bridge", version="0.1.0", lifespan=lifespan
    )
    app.state.runtime = runtime

    @app.get("/health")
    async def health() -> dict[str, object]:
        acp = runtime.client.health()
        binding_valid = acp.get("runtime", {}).get("bindingStatus") == "VALID"
        return {
            "status": "ok" if acp.get("running") is True and binding_valid else "degraded",
            "bridge": {"pid": os.getpid()},
            "acp": acp,
            "runtime": acp.get("runtime"),
        }

    @app.post("/session")
    async def create_session(request: SessionRequest) -> dict[str, object]:
        record = await runtime.sessions.get_or_create(
            request.project_id,
            request.cwd,
            continue_session=request.continue_session,
        )
        return record.model_dump(mode="json")

    @app.post("/session/{session_id}/prompt")
    async def prompt_session(
        session_id: str, request: DirectPromptRequest
    ) -> dict[str, object]:
        record = await runtime.sessions.get_by_session_id(session_id)
        if record is None:
            raise HTTPException(
                status_code=404, detail="session is not managed by this bridge"
            )
        if session_id not in runtime.client.active_sessions:
            try:
                await runtime.client.resume_session(session_id, record.cwd)
            except Exception as error:
                raise HTTPException(
                    status_code=409, detail=f"session resume failed: {error}"
                ) from error
        result = await runtime.client.send_prompt(
            session_id,
            request.prompt,
            timeout_seconds=request.timeout_seconds,
        )
        return result.model_dump(mode="json")

    @app.post("/session/{session_id}/cancel")
    async def cancel_session(session_id: str) -> dict[str, str]:
        if session_id not in runtime.client.active_sessions:
            raise HTTPException(status_code=404, detail="session is not active")
        await runtime.client.cancel(session_id)
        return {"status": "cancel_requested", "session_id": session_id}

    @app.post("/task", response_model=TaskResult)
    async def run_task(request: BridgeTaskRequest) -> TaskResult:
        task_id = request.task_id or datetime.now(timezone.utc).strftime(
            "%Y%m%d-%H%M%S-%f"
        )
        spec = TaskSpec(
            task_id=task_id,
            project_id=request.project_id,
            task_type=request.task_type,
            objective=request.instruction,
            instruction=request.instruction,
            workspace=request.cwd,
            outputs=[OutputSpec(path=path) for path in request.outputs],
            acceptance=request.acceptance,
            requirements=request.requirements,
            continue_session=request.continue_session,
            max_retries=request.max_retries,
        )
        return await runtime.runner.run(spec)

    @app.get("/task/{task_id}", response_model=TaskResult)
    async def get_task(task_id: str) -> TaskResult:
        result = runtime.runner.get_result(task_id)
        if result is not None:
            return result
        task_file = runtime.runner.task_store / _safe_task_id(task_id) / "task.json"
        if not task_file.is_file():
            raise HTTPException(status_code=404, detail="task not found")
        payload = json.loads(task_file.read_text(encoding="utf-8"))
        return TaskResult.model_validate(payload["result"])

    return app


def _safe_task_id(task_id: str) -> str:
    return "".join(
        character if character.isalnum() or character in "-_" else "_"
        for character in task_id
    )


app = create_app()


if __name__ == "__main__":
    uvicorn.run("app.api:app", host="127.0.0.1", port=8765, reload=False)
