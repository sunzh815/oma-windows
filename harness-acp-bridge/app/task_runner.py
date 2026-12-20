from __future__ import annotations

import asyncio
import json
import traceback
from collections import defaultdict
from pathlib import Path
from typing import Any

import yaml

from .acp_client import AcpClient
from .models import (
    CommandReceipt,
    PromptResult,
    TaskResult,
    TaskSpec,
    TaskStatus,
    ValidationResult,
    utc_now_iso,
)
from .session_manager import SessionManager
from .validator import ResultValidator


class TaskFiles:
    def __init__(self, root: Path, task_id: str) -> None:
        safe_task_id = "".join(
            character if character.isalnum() or character in "-_" else "_"
            for character in task_id
        )
        self.root = root / safe_task_id
        self.root.mkdir(parents=True, exist_ok=True)
        self.task_json = self.root / "task.json"
        self.events_jsonl = self.root / "events.jsonl"
        self.stderr_log = self.root / "stderr.log"
        self.validation_json = self.root / "validation.json"
        self.stderr_log.touch(exist_ok=True)

    def append_event(self, event: dict[str, Any]) -> None:
        with self.events_jsonl.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(event, ensure_ascii=False) + "\n")

    def append_error(self, error: BaseException) -> None:
        with self.stderr_log.open("a", encoding="utf-8") as handle:
            handle.write(f"[{utc_now_iso()}] {type(error).__name__}: {error}\n")
            handle.write("".join(traceback.format_exception(error)))

    def write_task(self, spec: TaskSpec, result: TaskResult) -> None:
        payload = {
            "spec": spec.model_dump(mode="json"),
            "result": result.model_dump(mode="json"),
        }
        self.task_json.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def write_validation(self, history: list[ValidationResult]) -> None:
        payload = {"history": [item.model_dump(mode="json") for item in history]}
        self.validation_json.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )


class TaskRunner:
    def __init__(
        self,
        client: AcpClient,
        sessions: SessionManager,
        validator: ResultValidator,
        *,
        task_store: str | Path,
        prompts_dir: str | Path,
    ) -> None:
        self.client = client
        self.sessions = sessions
        self.validator = validator
        self.task_store = Path(task_store).resolve()
        self.prompts_dir = Path(prompts_dir).resolve()
        self.results: dict[str, TaskResult] = {}
        self._project_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)

    async def run(self, spec: TaskSpec) -> TaskResult:
        async with self._project_locks[spec.project_id]:
            return await self._run_locked(spec)

    async def _run_locked(self, spec: TaskSpec) -> TaskResult:
        files = TaskFiles(self.task_store, spec.task_id)
        result = TaskResult(
            task_id=spec.task_id,
            project_id=spec.project_id,
            status=TaskStatus.QUEUED,
        )
        self.results[spec.task_id] = result
        validation_history: list[ValidationResult] = []
        files.write_task(spec, result)
        try:
            self._validate_task_paths(spec)
            await self.client.start()
            self._set_status(files, spec, result, TaskStatus.RUNNING)
            session = await self.sessions.get_or_create(
                spec.project_id,
                spec.workspace,
                continue_session=spec.continue_session,
            )
            result.session_id = session.session_id
            files.write_task(spec, result)

            last_prompt_result: PromptResult | None = None
            for attempt_index in range(spec.max_retries + 1):
                result.attempts = attempt_index + 1
                if attempt_index:
                    result.repair_count = attempt_index
                    self._set_status(files, spec, result, TaskStatus.REPAIRING)
                    prompt = self._repair_prompt(spec, validation_history[-1])
                else:
                    prompt = self._task_prompt(spec)
                self._set_status(files, spec, result, TaskStatus.RUNNING)

                tool_names: dict[str, str] = {}

                async def event_sink(event: dict[str, Any]) -> None:
                    files.append_event(event)
                    data = event.get("data")
                    if not isinstance(data, dict):
                        data = {}
                    if event.get("event") == "tool_call":
                        tool_call_id = data.get("toolCallId")
                        title = data.get("title")
                        if isinstance(tool_call_id, str) and isinstance(title, str):
                            tool_names[tool_call_id] = title
                    receipt = self._command_receipt(event, tool_names)
                    if receipt is not None and all(
                        item.tool_call_id != receipt.tool_call_id
                        for item in result.command_receipts
                    ):
                        result.command_receipts.append(receipt)
                        files.write_task(spec, result)
                    if event.get("event") == "permission_request":
                        self._set_status(
                            files, spec, result, TaskStatus.WAITING_PERMISSION
                        )
                        self._set_status(files, spec, result, TaskStatus.RUNNING)

                last_prompt_result = await self.client.send_prompt(
                    session.session_id,
                    prompt,
                    event_sink=event_sink,
                )
                result.assistant_text = last_prompt_result.assistant_text
                if last_prompt_result.stop_reason == "cancelled":
                    result.error = "Harness prompt was cancelled"
                    self._set_status(files, spec, result, TaskStatus.CANCELLED)
                    return result
                self._set_status(files, spec, result, TaskStatus.VALIDATING)
                validation = await asyncio.to_thread(self.validator.validate, spec)
                validation_history.append(validation)
                files.write_validation(validation_history)
                result.validation = validation
                files.write_task(spec, result)
                if validation.passed:
                    result.artifacts = [
                        str(path)
                        for path in self.validator.artifact_paths(spec)
                        if path.is_file()
                    ]
                    self._set_status(files, spec, result, TaskStatus.COMPLETED)
                    return result

            result.error = (
                "acceptance criteria failed after repair limit: "
                + "; ".join(validation_history[-1].failures)
            )
            self._set_status(files, spec, result, TaskStatus.FAILED)
            return result
        except asyncio.CancelledError:
            result.error = "task cancelled"
            self._set_status(files, spec, result, TaskStatus.CANCELLED)
            raise
        except Exception as error:  # noqa: BLE001 - task boundary must persist every operational failure
            result.error = f"{type(error).__name__}: {error}"
            files.append_error(error)
            self._set_status(files, spec, result, TaskStatus.FAILED)
            return result

    def get_result(self, task_id: str) -> TaskResult | None:
        return self.results.get(task_id)

    def _task_prompt(self, spec: TaskSpec) -> str:
        sections = [self._read_prompt("system_execution.md")]
        if spec.task_type in {"document_edit", "docx"} or any(
            Path(output.path).suffix.lower() == ".docx" for output in spec.outputs
        ):
            sections.append(self._read_prompt("document_task.md"))
        payload = spec.model_dump(mode="json")
        sections.extend(
            [
                "下面是上层 Agent 已解析的结构化 TaskSpec。它是本轮执行合同：",
                "```json\n"
                + json.dumps(payload, ensure_ascii=False, indent=2)
                + "\n```",
                "在当前 workspace 中实际执行 instruction/objective，并满足全部 acceptance。",
            ]
        )
        return "\n\n".join(sections)

    def _repair_prompt(self, spec: TaskSpec, validation: ValidationResult) -> str:
        failure_lines = "\n".join(f"- {message}" for message in validation.failures)
        outputs = "\n".join(
            f"- {self.validator.resolve_artifact(spec.workspace, output.path)}"
            for output in spec.outputs
        )
        return "\n\n".join(
            [
                self._read_prompt("system_execution.md"),
                self._read_prompt("repair_task.md"),
                "验证失败：\n" + failure_lines,
                "必须修复并验证这些实际输出路径：\n" + outputs,
                "原始目标：\n" + spec.objective,
                "原始指令：\n" + (spec.instruction or spec.objective),
            ]
        )

    def _validate_task_paths(self, spec: TaskSpec) -> None:
        for output in spec.outputs:
            self.validator.resolve_artifact(spec.workspace, output.path)
        for item in spec.inputs:
            path = self.validator.resolve_artifact(spec.workspace, item)
            if not path.is_file():
                raise FileNotFoundError(f"input does not exist: {path}")
        for criterion in spec.acceptance:
            if criterion.path is not None:
                self.validator.resolve_artifact(spec.workspace, criterion.path)

    def _read_prompt(self, name: str) -> str:
        return (self.prompts_dir / name).read_text(encoding="utf-8").strip()

    @staticmethod
    def _command_receipt(
        event: dict[str, Any], tool_names: dict[str, str]
    ) -> CommandReceipt | None:
        """Accept only the DSH canonical receipt carried by ACP rawOutput."""
        if event.get("event") != "tool_call_update":
            return None
        data = event.get("data")
        if not isinstance(data, dict):
            return None
        tool_call_id = data.get("toolCallId")
        raw_output = data.get("rawOutput")
        if not isinstance(tool_call_id, str) or not isinstance(raw_output, dict):
            return None
        canonical = raw_output.get("dshCommandReceipt")
        tool = tool_names.get(tool_call_id)
        if tool not in {"pwsh", "bash"} or not isinstance(canonical, dict):
            return None
        payload = {
            "schemaVersion": 1,
            "toolCallId": tool_call_id,
            "tool": tool,
            **canonical,
        }
        try:
            return CommandReceipt.model_validate(payload)
        except ValueError:
            return None

    @staticmethod
    def _set_status(
        files: TaskFiles, spec: TaskSpec, result: TaskResult, status: TaskStatus
    ) -> None:
        result.status = status
        result.updated_at = utc_now_iso()
        files.append_event(
            {"timestamp": utc_now_iso(), "event": "task_status", "status": status}
        )
        files.write_task(spec, result)


def load_bridge_paths(config_path: str | Path) -> dict[str, Any]:
    path = Path(config_path).resolve()
    payload = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    data = payload.get("bridge", payload)
    base = path.parent

    def resolve(value: str | Path) -> Path:
        candidate = Path(value)
        return (
            candidate.resolve()
            if candidate.is_absolute()
            else (base / candidate).resolve()
        )

    return {
        "session_store": resolve(data.get("session_store", "work/sessions.json")),
        "task_store": resolve(data.get("task_store", "work/tasks")),
        "prompts_dir": (base / "prompts").resolve(),
    }
