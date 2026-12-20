from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
import os
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml
from acp import PROTOCOL_VERSION
from acp.client import ClientSideConnection
from acp.schema import (
    Implementation,
    PermissionOption,
    RequestPermissionResponse,
    TextContentBlock,
)
from acp.stdio import spawn_agent_process

from .models import PromptResult
from .permission import PermissionController
from .runtime_identity import RuntimeIdentity, RuntimeIdentityError
from .workspace_access import prepare_managed_workspace

EventSink = Callable[[dict[str, Any]], Awaitable[None] | None]


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class AcpClientConfig:
    server_command: tuple[str, ...]
    launch_cwd: Path
    runtime_identity: RuntimeIdentity
    permission_mode: str = "workspace-write"
    prompt_timeout_seconds: float = 300.0
    startup_timeout_seconds: float = 90.0
    shutdown_timeout_seconds: float = 8.0
    stream_limit_bytes: int = 16 * 1024 * 1024
    acp_stderr_log: Path = Path("logs/acp-server-stderr.log")
    allow_once_roots: tuple[Path, ...] = ()
    managed_workspace_root: Path | None = None

    @classmethod
    def from_yaml(cls, path: str | Path) -> AcpClientConfig:
        config_path = Path(path).resolve()
        payload = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
        data = payload.get("bridge", payload)
        base = config_path.parent

        def resolve_path(value: str | Path) -> Path:
            candidate = Path(value)
            return (
                candidate.resolve()
                if candidate.is_absolute()
                else (base / candidate).resolve()
            )

        command = tuple(str(item) for item in data["server_command"])
        if not command:
            raise ValueError("bridge.server_command must not be empty")
        manifest = resolve_path(data["runtime_manifest"])
        identity = RuntimeIdentity.from_manifest(manifest)
        if len(command) < 2 or Path(command[1]).resolve() != identity.entrypoint:
            raise RuntimeIdentityError(
                "bridge.server_command must name the controlled runtime manifest entrypoint"
            )
        if "--profile" not in command or command[command.index("--profile") + 1 : command.index("--profile") + 2] != ("acp",):
            raise RuntimeIdentityError("bridge.server_command must explicitly select the ACP profile")
        return cls(
            server_command=command,
            launch_cwd=resolve_path(data.get("launch_cwd", base)),
            runtime_identity=identity,
            permission_mode=str(data.get("permission_mode", "workspace-write")),
            prompt_timeout_seconds=float(data.get("prompt_timeout_seconds", 300)),
            startup_timeout_seconds=float(data.get("startup_timeout_seconds", 90)),
            shutdown_timeout_seconds=float(data.get("shutdown_timeout_seconds", 8)),
            stream_limit_bytes=int(data.get("stream_limit_bytes", 16 * 1024 * 1024)),
            acp_stderr_log=resolve_path(
                data.get("acp_stderr_log", "logs/acp-server-stderr.log")
            ),
            allow_once_roots=tuple(
                resolve_path(item) for item in data.get("allow_once_roots", [])
            ),
            managed_workspace_root=(
                (base / data["managed_workspace_root"]).absolute()
                if data.get("managed_workspace_root") else None
            ),
        )


class _AcpCallbacks:
    def __init__(self, owner: AcpClient) -> None:
        self.owner = owner

    async def session_update(self, session_id: str, update: Any, **kwargs: Any) -> None:
        payload = update.model_dump(mode="json", by_alias=True)
        event = {
            "timestamp": _utc_now(),
            "event": payload.get("sessionUpdate", "session_update"),
            "session_id": session_id,
            "data": payload,
        }
        await self.owner._emit(session_id, event)

    async def request_permission(
        self,
        session_id: str,
        tool_call: Any,
        options: list[PermissionOption],
        **kwargs: Any,
    ) -> RequestPermissionResponse:
        response = self.owner.permission_controller.decide(options, tool_call)
        event = {
            "timestamp": _utc_now(),
            "event": "permission_request",
            "session_id": session_id,
            "data": {
                "tool_call": tool_call.model_dump(mode="json", by_alias=True),
                "options": [
                    item.model_dump(mode="json", by_alias=True) for item in options
                ],
                "decision": response.model_dump(mode="json", by_alias=True),
            },
        }
        await self.owner._emit(session_id, event)
        return response


class AcpClient:
    """Persistent ACP v1 client backed by the official Python ACP SDK."""

    def __init__(self, config: AcpClientConfig) -> None:
        self.config = config
        self.permission_controller = PermissionController(config.allow_once_roots)
        self.connection: ClientSideConnection | None = None
        self.process: asyncio.subprocess.Process | None = None
        self.initialize_response: Any = None
        self._process_context: Any = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._event_sinks: dict[str, EventSink] = {}
        self._active_sessions: set[str] = set()
        self._lifecycle_lock = asyncio.Lock()
        self._restart_count = 0
        self._logger = logging.getLogger("harness_acp_bridge.acp")

    @property
    def active_sessions(self) -> frozenset[str]:
        return frozenset(self._active_sessions)

    def _is_alive(self) -> bool:
        """True only while a live controlled ACP child process is attached."""
        return self.process is not None and self.process.returncode is None

    async def start(self) -> None:
        async with self._lifecycle_lock:
            if self.connection is not None:
                if self._is_alive():
                    return
                # The ACP child exited while this Bridge stayed up. Without this
                # branch the stale handle would be reused, /health would report
                # degraded forever, and every request would fail until an
                # operator restarted the whole Bridge.
                exit_code = self.process.returncode if self.process else None
                exited_pid = self.process.pid if self.process else None
                self._logger.warning(
                    "controlled ACP child exited (pid=%s exit_code=%s); restarting it",
                    exited_pid,
                    exit_code,
                )
                try:
                    await asyncio.wait_for(
                        self._stop_unlocked(),
                        timeout=max(self.config.shutdown_timeout_seconds * 2, 5.0),
                    )
                except asyncio.TimeoutError:
                    # _stop_unlocked clears its own handles before awaiting, so a
                    # timed-out teardown still leaves this object reusable.
                    self._logger.warning(
                        "timed out tearing down the exited ACP child; continuing with a fresh runtime"
                    )
                self._restart_count += 1
            self.config.runtime_identity.require_valid()
            if (
                not self.config.launch_cwd.is_absolute()
                or not self.config.launch_cwd.is_dir()
            ):
                raise ValueError(
                    f"ACP launch_cwd is not an existing absolute directory: {self.config.launch_cwd}"
                )
            self.config.acp_stderr_log.parent.mkdir(parents=True, exist_ok=True)
            env = self._server_environment()
            command, *args = self.config.server_command
            process_context = spawn_agent_process(
                _AcpCallbacks(self),
                command,
                *args,
                env=env,
                cwd=self.config.launch_cwd,
                transport_kwargs={
                    "limit": self.config.stream_limit_bytes,
                    "shutdown_timeout": self.config.shutdown_timeout_seconds,
                },
            )
            self._process_context = process_context
            try:
                connection, process = await process_context.__aenter__()
                self.connection = connection
                self.process = process
                self._stderr_task = asyncio.create_task(
                    self._drain_stderr(process.stderr)
                )
                self.initialize_response = await asyncio.wait_for(
                    connection.initialize(
                        protocol_version=PROTOCOL_VERSION,
                        client_info=Implementation(
                            name="harness-acp-bridge", version="0.1.0"
                        ),
                    ),
                    timeout=self.config.startup_timeout_seconds,
                )
                if self.initialize_response.protocol_version != PROTOCOL_VERSION:
                    raise RuntimeError(
                        f"unsupported ACP protocol version: {self.initialize_response.protocol_version}"
                    )
            except BaseException:
                await self._stop_unlocked()
                raise

    async def stop(self) -> None:
        async with self._lifecycle_lock:
            await self._stop_unlocked()

    async def _stop_unlocked(self) -> None:
        process_context = self._process_context
        stderr_task = self._stderr_task
        self.connection = None
        self.process = None
        self.initialize_response = None
        self._process_context = None
        self._stderr_task = None
        self._event_sinks.clear()
        self._active_sessions.clear()
        if process_context is not None:
            with contextlib.suppress(Exception):
                await process_context.__aexit__(None, None, None)
        if stderr_task is not None:
            try:
                await asyncio.wait_for(
                    stderr_task, timeout=self.config.shutdown_timeout_seconds
                )
            except asyncio.TimeoutError:
                stderr_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await stderr_task

    async def create_session(self, cwd: str | Path) -> str:
        workspace = self._validate_cwd(cwd)
        if self.config.permission_mode == "workspace-write":
            prepare_managed_workspace(Path(cwd), self.config.managed_workspace_root)
        connection = await self._connection()
        response = await asyncio.wait_for(
            connection.new_session(cwd=str(workspace), mcp_servers=[]),
            timeout=self.config.startup_timeout_seconds,
        )
        self._active_sessions.add(response.session_id)
        return response.session_id

    async def resume_session(self, session_id: str, cwd: str | Path) -> str:
        connection = await self._connection()
        workspace = self._validate_cwd(cwd)
        response = await asyncio.wait_for(
            connection.resume_session(
                session_id=session_id, cwd=str(workspace), mcp_servers=[]
            ),
            timeout=self.config.startup_timeout_seconds,
        )
        self._active_sessions.add(session_id)
        return getattr(response, "session_id", session_id)

    async def close_session(self, session_id: str) -> None:
        connection = await self._connection()
        await asyncio.wait_for(
            connection.close_session(session_id=session_id),
            timeout=self.config.shutdown_timeout_seconds * 4,
        )
        self._active_sessions.discard(session_id)

    async def send_prompt(
        self,
        session_id: str,
        prompt: str,
        *,
        timeout_seconds: float | None = None,
        event_sink: EventSink | None = None,
    ) -> PromptResult:
        if not prompt.strip():
            raise ValueError("prompt must not be blank")
        connection = await self._connection()
        if session_id not in self._active_sessions:
            raise ValueError(f"session is not active in this ACP process: {session_id}")
        events: list[dict[str, Any]] = []
        assistant_chunks: list[str] = []

        async def collect(event: dict[str, Any]) -> None:
            events.append(event)
            if event["event"] == "agent_message_chunk":
                content = event["data"].get("content", {})
                text = content.get("text")
                if isinstance(text, str):
                    assistant_chunks.append(text)
            if event_sink is not None:
                result = event_sink(event)
                if inspect.isawaitable(result):
                    await result

        if session_id in self._event_sinks:
            raise RuntimeError(f"session already has an in-flight prompt: {session_id}")
        self._event_sinks[session_id] = collect
        try:
            response = await asyncio.wait_for(
                connection.prompt(
                    session_id=session_id,
                    prompt=[TextContentBlock(type="text", text=prompt)],
                ),
                timeout=timeout_seconds or self.config.prompt_timeout_seconds,
            )
        except asyncio.TimeoutError:
            await connection.cancel(session_id=session_id)
            raise
        finally:
            self._event_sinks.pop(session_id, None)
        return PromptResult(
            session_id=session_id,
            stop_reason=str(response.stop_reason),
            assistant_text="".join(assistant_chunks),
            events=events,
        )

    async def cancel(self, session_id: str) -> None:
        connection = await self._connection()
        await connection.cancel(session_id=session_id)

    def health(self) -> dict[str, Any]:
        running = self._is_alive()
        try:
            runtime = self.config.runtime_identity.check()
        except RuntimeIdentityError as error:
            runtime = {
                **self.config.runtime_identity.binding(),
                "runtimePath": str(self.config.runtime_identity.artifact_root),
                "entrypoint": str(self.config.runtime_identity.entrypoint),
                "bindingStatus": "QUALIFICATION_STALE",
                "error": str(error),
            }
        return {
            "running": running,
            # Only ever report a PID for a child that is actually alive, so a
            # dead child can never be mistaken for a healthy one.
            "pid": self.process.pid if running and self.process else None,
            "exit_code": (
                self.process.returncode
                if self.process is not None and not running
                else None
            ),
            "restarts": self._restart_count,
            "protocol_version": getattr(
                self.initialize_response, "protocol_version", None
            ),
            "agent": (
                self.initialize_response.agent_info.model_dump(
                    mode="json", by_alias=True
                )
                if self.initialize_response is not None
                and self.initialize_response.agent_info is not None
                else None
            ),
            "active_sessions": sorted(self._active_sessions),
            "runtime": runtime,
        }

    async def _emit(self, session_id: str, event: dict[str, Any]) -> None:
        sink = self._event_sinks.get(session_id)
        if sink is None:
            return
        result = sink(event)
        if inspect.isawaitable(result):
            await result

    async def _drain_stderr(self, stream: asyncio.StreamReader | None) -> None:
        if stream is None:
            return
        with self.config.acp_stderr_log.open("ab") as handle:
            while chunk := await stream.read(8192):
                handle.write(chunk)
                handle.flush()

    def _require_connection(self) -> ClientSideConnection:
        if self.connection is None:
            raise RuntimeError("ACP client is not started")
        if self.process is not None and self.process.returncode is not None:
            raise RuntimeError(f"ACP server exited with code {self.process.returncode}")
        return self.connection

    async def _connection(self) -> ClientSideConnection:
        """Hand back a live connection, restarting the controlled runtime if needed.

        Every session/task/cancel path goes through here, so all of them keep
        using one supervised ACP child rather than a per-request process.
        """
        if self.connection is None or not self._is_alive():
            await self.start()
        return self._require_connection()

    @staticmethod
    def _validate_cwd(cwd: str | Path) -> Path:
        workspace = Path(cwd).expanduser()
        if not workspace.is_absolute():
            raise ValueError("session cwd must be absolute")
        workspace = workspace.resolve()
        if not workspace.is_dir():
            raise ValueError(
                f"session cwd does not exist or is not a directory: {workspace}"
            )
        return workspace

    def _server_environment(self) -> Mapping[str, str]:
        env = {"DSH_PERMISSION_MODE": self.config.permission_mode}
        for name in ("DEEPSEEK_API_KEY", "DSH_HOME"):
            if value := os.environ.get(name):
                env[name] = value
        return env
