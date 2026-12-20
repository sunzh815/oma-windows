from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from pathlib import Path

import yaml

from .acp_client import AcpClient, AcpClientConfig
from .session_manager import SessionManager
from .task_runner import TaskRunner, load_bridge_paths
from .validator import ResultValidator


@dataclass
class BridgeRuntime:
    client: AcpClient
    sessions: SessionManager
    validator: ResultValidator
    runner: TaskRunner
    config_path: Path

    async def start(self, *, acp_retry_delays: tuple[float, ...] = ()) -> None:
        # At interactive logon the first ACP handshake can time out. start()
        # cleans up the failed child before returning control to the caller.
        for delay in acp_retry_delays:
            try:
                await self.client.start()
                break
            except TimeoutError:
                logging.getLogger(__name__).warning(
                    "ACP initialization timed out; retrying startup in %s seconds", delay
                )
                await asyncio.sleep(delay)
        else:
            await self.client.start()
        await self.sessions.load()

    async def stop(self) -> None:
        await self.client.stop()


def build_runtime(config_path: str | Path) -> BridgeRuntime:
    path = Path(config_path).resolve()
    payload = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    data = payload.get("bridge", payload)
    root = path.parent
    log_path = Path(data.get("log_file", "logs/bridge.log"))
    if not log_path.is_absolute():
        log_path = (root / log_path).resolve()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        handlers=[logging.FileHandler(log_path, encoding="utf-8")],
        force=True,
    )
    client = AcpClient(AcpClientConfig.from_yaml(path))
    paths = load_bridge_paths(path)
    sessions = SessionManager(client, paths["session_store"])
    validator = ResultValidator()
    runner = TaskRunner(
        client,
        sessions,
        validator,
        task_store=paths["task_store"],
        prompts_dir=paths["prompts_dir"],
    )
    return BridgeRuntime(
        client=client,
        sessions=sessions,
        validator=validator,
        runner=runner,
        config_path=path,
    )
