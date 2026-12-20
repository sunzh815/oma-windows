from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path

from .acp_client import AcpClient
from .models import SessionRecord, utc_now_iso


class SessionManager:
    """Persistent ``project_id -> ACP session`` mapping."""

    def __init__(self, client: AcpClient, store_path: str | Path) -> None:
        self.client = client
        self.store_path = Path(store_path).resolve()
        self._records: dict[str, SessionRecord] = {}
        self._lock = asyncio.Lock()
        self._loaded = False
        self._logger = logging.getLogger("harness_acp_bridge.sessions")

    async def load(self) -> None:
        async with self._lock:
            if self._loaded:
                return
            if self.store_path.exists():
                payload = json.loads(self.store_path.read_text(encoding="utf-8"))
                self._records = {
                    project_id: SessionRecord.model_validate(record)
                    for project_id, record in payload.items()
                }
            self._loaded = True

    async def get_or_create(
        self, project_id: str, cwd: str | Path, continue_session: bool = True
    ) -> SessionRecord:
        if not project_id.strip():
            raise ValueError("project_id must not be blank")
        workspace = self.client._validate_cwd(cwd)
        await self.load()
        async with self._lock:
            existing = self._records.get(project_id)
            if (
                continue_session
                and existing is not None
                and Path(existing.cwd).resolve() == workspace
            ):
                if existing.session_id not in self.client.active_sessions:
                    try:
                        await self.client.resume_session(existing.session_id, workspace)
                    except Exception as error:  # noqa: BLE001 - an unusable durable session is replaced safely
                        self._logger.warning(
                            "ACP session resume failed; creating a replacement project_id=%s session_id=%s error=%s",
                            project_id,
                            existing.session_id,
                            error,
                        )
                        session_id = await self.client.create_session(workspace)
                        existing = SessionRecord(
                            project_id=project_id,
                            session_id=session_id,
                            cwd=str(workspace),
                        )
                        self._records[project_id] = existing
                    else:
                        existing.updated_at = utc_now_iso()
                await self._save_unlocked()
                return existing

            if (
                existing is not None
                and existing.session_id in self.client.active_sessions
            ):
                await self.client.close_session(existing.session_id)
            session_id = await self.client.create_session(workspace)
            record = SessionRecord(
                project_id=project_id, session_id=session_id, cwd=str(workspace)
            )
            self._records[project_id] = record
            await self._save_unlocked()
            return record

    async def get_by_session_id(self, session_id: str) -> SessionRecord | None:
        await self.load()
        async with self._lock:
            return next(
                (
                    item
                    for item in self._records.values()
                    if item.session_id == session_id
                ),
                None,
            )

    async def get_project(self, project_id: str) -> SessionRecord | None:
        await self.load()
        async with self._lock:
            return self._records.get(project_id)

    async def list_records(self) -> list[SessionRecord]:
        await self.load()
        async with self._lock:
            return list(self._records.values())

    async def close_project(self, project_id: str) -> None:
        await self.load()
        async with self._lock:
            record = self._records.get(project_id)
            if record is not None and record.session_id in self.client.active_sessions:
                await self.client.close_session(record.session_id)

    async def _save_unlocked(self) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            project_id: record.model_dump(mode="json")
            for project_id, record in sorted(self._records.items())
        }
        temporary = self.store_path.with_suffix(self.store_path.suffix + ".tmp")
        temporary.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        temporary.replace(self.store_path)
