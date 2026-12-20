from __future__ import annotations

import subprocess
from pathlib import Path

from docx import Document
from openpyxl import load_workbook
from pypdf import PdfReader

from .models import (
    AcceptanceCriterion,
    AcceptanceKind,
    TaskSpec,
    ValidationCheck,
    ValidationResult,
)


class ResultValidator:
    """Validate world state independently from the agent's self-report."""

    def validate(self, task: TaskSpec) -> ValidationResult:
        criteria = self._criteria_for(task)
        checks = [self._run_criterion(task, criterion) for criterion in criteria]
        return ValidationResult(
            passed=all(check.passed for check in checks), checks=checks
        )

    def resolve_artifact(self, workspace: str | Path, artifact: str | Path) -> Path:
        root = Path(workspace).resolve()
        candidate = Path(artifact)
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (root / candidate).resolve()
        )
        try:
            resolved.relative_to(root)
        except ValueError as error:
            raise ValueError(f"artifact escapes workspace: {artifact}") from error
        return resolved

    def artifact_paths(self, task: TaskSpec) -> list[Path]:
        return [
            self.resolve_artifact(task.workspace, output.path)
            for output in task.outputs
        ]

    def _criteria_for(self, task: TaskSpec) -> list[AcceptanceCriterion]:
        criteria: list[AcceptanceCriterion] = []
        for output in task.outputs:
            criteria.append(
                AcceptanceCriterion(kind=AcceptanceKind.EXISTS, path=output.path)
            )
            criteria.append(
                AcceptanceCriterion(kind=AcceptanceKind.NON_EMPTY, path=output.path)
            )
            suffix = Path(output.path).suffix.lower()
            if suffix == ".docx":
                criteria.append(
                    AcceptanceCriterion(kind=AcceptanceKind.DOCX_OPEN, path=output.path)
                )
            elif suffix in {".xlsx", ".xlsm"}:
                criteria.append(
                    AcceptanceCriterion(kind=AcceptanceKind.XLSX_OPEN, path=output.path)
                )
            elif suffix == ".pdf":
                criteria.append(
                    AcceptanceCriterion(kind=AcceptanceKind.PDF_OPEN, path=output.path)
                )
        criteria.extend(task.acceptance)
        return criteria

    def _run_criterion(
        self, task: TaskSpec, criterion: AcceptanceCriterion
    ) -> ValidationCheck:
        try:
            if criterion.kind == AcceptanceKind.COMMAND:
                return self._validate_command(task, criterion)
            assert criterion.path is not None
            path = self.resolve_artifact(task.workspace, criterion.path)
            return self._validate_path_criterion(path, criterion)
        except Exception as error:  # noqa: BLE001 - parser and filesystem failures are validation evidence
            return ValidationCheck(
                criterion=criterion.kind,
                passed=False,
                message=f"{criterion.kind} validation failed: {error}",
                evidence={"path": criterion.path} if criterion.path else {},
            )

    def _validate_path_criterion(
        self, path: Path, criterion: AcceptanceCriterion
    ) -> ValidationCheck:
        kind = criterion.kind
        if kind == AcceptanceKind.EXISTS:
            passed = path.is_file()
            return self._check(kind, passed, f"file does not exist: {path}", path=path)
        if kind == AcceptanceKind.NON_EMPTY:
            passed = path.is_file() and path.stat().st_size > 0
            return self._check(
                kind, passed, f"file is missing or empty: {path}", path=path
            )
        if kind == AcceptanceKind.EXACT_TEXT:
            actual = path.read_text(encoding="utf-8")
            expected = str(criterion.value)
            return self._check(
                kind,
                actual == expected,
                f"text mismatch in {path}: expected {expected!r}, got {actual!r}",
                path=path,
                actual=actual,
            )
        if kind == AcceptanceKind.CONTAINS:
            actual = path.read_text(encoding="utf-8")
            expected = str(criterion.value)
            return self._check(
                kind,
                expected in actual,
                f"required text {expected!r} not found in {path}",
                path=path,
            )
        if kind == AcceptanceKind.CONTAINS_ALL:
            actual = path.read_text(encoding="utf-8")
            expected_items = list(criterion.value or [])
            missing = [item for item in expected_items if item not in actual]
            return self._check(
                kind,
                not missing,
                f"required text missing from {path}: {missing}",
                path=path,
                missing=missing,
            )
        if kind in {
            AcceptanceKind.DOCX_OPEN,
            AcceptanceKind.DOCX_CONTAINS,
            AcceptanceKind.DOCX_TITLE,
        }:
            document = Document(path)
            text = self._docx_text(document)
            if kind == AcceptanceKind.DOCX_OPEN:
                return self._check(
                    kind,
                    bool(text.strip()),
                    f"DOCX has no readable text: {path}",
                    path=path,
                )
            if kind == AcceptanceKind.DOCX_CONTAINS:
                expected = str(criterion.value)
                return self._check(
                    kind,
                    expected in text,
                    f"required text {expected!r} not found in DOCX {path}",
                    path=path,
                )
            title = next(
                (
                    paragraph.text.strip()
                    for paragraph in document.paragraphs
                    if paragraph.text.strip()
                ),
                "",
            )
            expected_title = str(criterion.value)
            return self._check(
                kind,
                title == expected_title,
                f"DOCX title mismatch in {path}: expected {expected_title!r}, got {title!r}",
                path=path,
                actual=title,
            )
        if kind == AcceptanceKind.XLSX_OPEN:
            workbook = load_workbook(path, read_only=True, data_only=False)
            try:
                sheet_names = workbook.sheetnames
            finally:
                workbook.close()
            return self._check(
                kind, bool(sheet_names), f"XLSX has no worksheets: {path}", path=path
            )
        if kind == AcceptanceKind.PDF_OPEN:
            reader = PdfReader(str(path))
            return self._check(
                kind, len(reader.pages) > 0, f"PDF has no pages: {path}", path=path
            )
        raise ValueError(f"unsupported acceptance kind: {kind}")

    def _validate_command(
        self, task: TaskSpec, criterion: AcceptanceCriterion
    ) -> ValidationCheck:
        assert criterion.command is not None
        completed = subprocess.run(
            criterion.command,
            cwd=task.workspace,
            capture_output=True,
            text=True,
            timeout=criterion.timeout_seconds,
            shell=False,
            check=False,
        )
        output = (completed.stdout + completed.stderr)[-8000:]
        return ValidationCheck(
            criterion=criterion.kind,
            passed=completed.returncode == 0,
            message=(
                f"command passed: {criterion.command}"
                if completed.returncode == 0
                else f"command failed with exit code {completed.returncode}: {criterion.command}"
            ),
            evidence={"returncode": completed.returncode, "output": output},
        )

    @staticmethod
    def _docx_text(document: Document) -> str:
        chunks = [paragraph.text for paragraph in document.paragraphs]
        for table in document.tables:
            for row in table.rows:
                chunks.extend(cell.text for cell in row.cells)
        return "\n".join(chunks)

    @staticmethod
    def _check(
        criterion: AcceptanceKind,
        passed: bool,
        failure_message: str,
        *,
        path: Path,
        **evidence: object,
    ) -> ValidationCheck:
        details = {"path": str(path), **evidence}
        return ValidationCheck(
            criterion=criterion,
            passed=passed,
            message=f"{criterion} passed: {path}" if passed else failure_message,
            evidence=details,
        )
