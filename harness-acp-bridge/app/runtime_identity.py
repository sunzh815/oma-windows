from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping


class RuntimeIdentityError(ValueError):
    """The configured DSH artifact cannot be proven to be the declared runtime."""


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


DEFAULT_COMMAND_RUNTIME_PATHS = (
    "apps/cli/lib",
    "apps/cli/package.json",
    "packages/acp/acp/lib",
    "packages/acp/acp/package.json",
    "packages/core/tools/lib",
    "packages/core/tools/package.json",
    "packages/shell/shell/lib",
    "packages/shell/shell/package.json",
    "packages/shell/pwsh-local/lib",
    "packages/shell/pwsh-local/package.json",
    "packages/shell/tool-pwsh/lib",
    "packages/shell/tool-pwsh/package.json",
)


def artifact_records(root: Path, paths: tuple[str, ...]) -> list[dict[str, str]]:
    """Hash the fixed execution closure for the qualified command capability."""
    root = root.resolve()
    if not root.is_dir():
        raise RuntimeIdentityError(f"runtime artifact root is not a directory: {root}")
    candidates: set[Path] = set()
    for relative_path in paths:
        candidate = (root / relative_path).resolve()
        try:
            candidate.relative_to(root)
        except ValueError as error:
            raise RuntimeIdentityError(f"runtime fingerprint path escapes artifact root: {relative_path}") from error
        if candidate.is_file():
            candidates.add(candidate)
        elif candidate.is_dir():
            candidates.update(item for item in candidate.rglob("*") if item.is_file())
        else:
            raise RuntimeIdentityError(f"runtime fingerprint path is missing: {candidate}")
    records = [
        {"path": candidate.relative_to(root).as_posix(), "sha256": _sha256(candidate)}
        for candidate in sorted(candidates, key=lambda item: item.relative_to(root).as_posix())
    ]
    if not records:
        raise RuntimeIdentityError(f"runtime artifact has no files: {root}")
    return records


def artifact_fingerprint(records: list[dict[str, str]]) -> str:
    canonical = json.dumps(records, ensure_ascii=True, separators=(",", ":"), sort_keys=True)
    return f"sha256:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}"


def fingerprint_artifact(root: Path, paths: tuple[str, ...]) -> tuple[str, list[dict[str, str]]]:
    records = artifact_records(root, paths)
    return artifact_fingerprint(records), records


def _require_text(payload: Mapping[str, Any], name: str) -> str:
    value = payload.get(name)
    if not isinstance(value, str) or not value.strip():
        raise RuntimeIdentityError(f"runtime manifest requires non-empty {name}")
    return value


@dataclass(frozen=True)
class RuntimeIdentity:
    manifest_path: Path
    artifact_root: Path
    entrypoint: Path
    agent_id: str
    upstream_version: str
    oma_runtime_version: str
    source_revision: str
    source_patch_fingerprint: str
    platform: str
    command_tool: str
    expected_fingerprint: str
    artifact_file_count: int
    artifact_paths: tuple[str, ...]

    @classmethod
    def from_manifest(cls, manifest_path: str | Path) -> "RuntimeIdentity":
        path = Path(manifest_path).resolve()
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except OSError as error:
            raise RuntimeIdentityError(f"cannot read runtime manifest: {path}") from error
        except json.JSONDecodeError as error:
            raise RuntimeIdentityError(f"runtime manifest is not valid JSON: {path}") from error
        if not isinstance(payload, dict):
            raise RuntimeIdentityError("runtime manifest must be an object")
        artifact_root = (path.parent / _require_text(payload, "artifactRoot")).resolve()
        entrypoint = (artifact_root / _require_text(payload, "entrypoint")).resolve()
        try:
            entrypoint.relative_to(artifact_root)
        except ValueError as error:
            raise RuntimeIdentityError("runtime manifest entrypoint escapes artifact root") from error
        if not entrypoint.is_file():
            raise RuntimeIdentityError(f"runtime manifest entrypoint is invalid: {entrypoint}")
        expected = _require_text(payload, "buildFingerprint")
        if not expected.startswith("sha256:") or len(expected) != 71:
            raise RuntimeIdentityError("runtime manifest buildFingerprint must be sha256:<64 hex>")
        count = payload.get("artifactFileCount")
        if not isinstance(count, int) or count <= 0:
            raise RuntimeIdentityError("runtime manifest artifactFileCount must be a positive integer")
        paths = payload.get("artifactPaths")
        if not isinstance(paths, list) or not paths or not all(isinstance(item, str) and item for item in paths):
            raise RuntimeIdentityError("runtime manifest artifactPaths must be a non-empty string array")
        return cls(
            manifest_path=path,
            artifact_root=artifact_root,
            entrypoint=entrypoint,
            agent_id=_require_text(payload, "agentId"),
            upstream_version=_require_text(payload, "upstreamVersion"),
            oma_runtime_version=_require_text(payload, "omaRuntimeVersion"),
            source_revision=_require_text(payload, "sourceRevision"),
            source_patch_fingerprint=_require_text(payload, "sourcePatchFingerprint"),
            platform=_require_text(payload, "platform"),
            command_tool=_require_text(payload, "commandTool"),
            expected_fingerprint=expected,
            artifact_file_count=count,
            artifact_paths=tuple(paths),
        )

    def binding(self) -> dict[str, str]:
        return {
            "agentId": self.agent_id,
            "version": self.oma_runtime_version,
            "fingerprint": self.expected_fingerprint,
            "platform": self.platform,
            "commandTool": self.command_tool,
        }

    def check(self) -> dict[str, Any]:
        actual, records = fingerprint_artifact(self.artifact_root, self.artifact_paths)
        valid = actual == self.expected_fingerprint and len(records) == self.artifact_file_count
        return {
            **self.binding(),
            "runtimePath": str(self.artifact_root),
            "entrypoint": str(self.entrypoint),
            "sourceRevision": self.source_revision,
            "sourcePatchFingerprint": self.source_patch_fingerprint,
            "bindingStatus": "VALID" if valid else "QUALIFICATION_STALE",
            "actualFingerprint": actual,
            "expectedFingerprint": self.expected_fingerprint,
            "artifactFileCount": len(records),
            "expectedArtifactFileCount": self.artifact_file_count,
        }

    def require_valid(self) -> dict[str, Any]:
        result = self.check()
        if result["bindingStatus"] != "VALID":
            raise RuntimeIdentityError(
                "controlled runtime fingerprint mismatch: qualification is stale "
                f"(expected {self.expected_fingerprint}, got {result['actualFingerprint']})"
            )
        return result


def qualification_binding_status(
    expected: Mapping[str, Any], current: Mapping[str, Any]
) -> dict[str, Any]:
    """Fail closed unless every capability-scope identity field is identical."""
    fields = ("agentId", "version", "fingerprint", "platform", "commandTool")
    mismatches = [
        field for field in fields if expected.get(field) != current.get(field)
    ]
    return {
        "status": "VALID" if not mismatches else "QUALIFICATION_STALE",
        "mismatches": mismatches,
        "expected": {field: expected.get(field) for field in fields},
        "current": {field: current.get(field) for field in fields},
    }


def write_runtime_manifest(
    runtime_root: Path,
    *,
    agent_id: str,
    upstream_version: str,
    oma_runtime_version: str,
    source_revision: str,
    source_patch_fingerprint: str,
    platform: str,
    command_tool: str,
    entrypoint: str = "lib/bin.js",
    artifact_paths: tuple[str, ...] = DEFAULT_COMMAND_RUNTIME_PATHS,
) -> Path:
    root = runtime_root.resolve()
    target = root / "runtime-manifest.json"
    if not (root / entrypoint).is_file():
        raise RuntimeIdentityError(f"runtime entrypoint does not exist: {root / entrypoint}")
    fingerprint, records = fingerprint_artifact(root, artifact_paths)
    payload = {
        "schemaVersion": 1,
        "agentId": agent_id,
        "upstreamVersion": upstream_version,
        "omaRuntimeVersion": oma_runtime_version,
        "sourceRevision": source_revision,
        "sourcePatchFingerprint": source_patch_fingerprint,
        "platform": platform,
        "commandTool": command_tool,
        "artifactRoot": ".",
        "entrypoint": entrypoint,
        "fingerprintAlgorithm": "sha256-canonical-file-manifest-v1",
        "buildFingerprint": fingerprint,
        "artifactFileCount": len(records),
        "artifactPaths": list(artifact_paths),
        "receiptPatch": "dsh-command-receipt-v1",
    }
    target.write_text(f"{json.dumps(payload, indent=2)}\n", encoding="utf-8")
    (root / "runtime-files.json").write_text(
        f"{json.dumps(records, indent=2)}\n", encoding="utf-8"
    )
    return target
