from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any

from acp.schema import (
    AllowedOutcome,
    DeniedOutcome,
    PermissionOption,
    RequestPermissionResponse,
)


class PermissionController:
    """Conservative one-shot permission policy for ACP requests.

    The default is rejection. A request can be allowed once only when every
    absolute path visible in the tool input is under one configured whitelist
    root and the server offered an ``allow_once`` option.
    """

    def __init__(self, allow_once_roots: Iterable[str | Path] = ()) -> None:
        self.allow_once_roots = tuple(Path(root).resolve() for root in allow_once_roots)

    def decide(
        self, options: list[PermissionOption], tool_call: Any
    ) -> RequestPermissionResponse:
        allow_option = next(
            (item for item in options if item.kind == "allow_once"), None
        )
        if allow_option is None or not self.allow_once_roots:
            return self.reject()

        raw_input = getattr(tool_call, "raw_input", None)
        paths = tuple(self._absolute_paths(raw_input))
        if not paths:
            return self.reject()
        if all(
            any(self._is_within(path, root) for root in self.allow_once_roots)
            for path in paths
        ):
            return RequestPermissionResponse(
                outcome=AllowedOutcome(
                    outcome="selected", option_id=allow_option.option_id
                )
            )
        return self.reject()

    @staticmethod
    def reject() -> RequestPermissionResponse:
        return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

    @classmethod
    def _absolute_paths(cls, value: Any) -> Iterable[Path]:
        if isinstance(value, dict):
            for child in value.values():
                yield from cls._absolute_paths(child)
        elif isinstance(value, list):
            for child in value:
                yield from cls._absolute_paths(child)
        elif isinstance(value, str):
            candidate = Path(value)
            if candidate.is_absolute():
                yield candidate.resolve()

    @staticmethod
    def _is_within(path: Path, root: Path) -> bool:
        try:
            path.relative_to(root)
        except ValueError:
            return False
        return True
