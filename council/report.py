"""Итоговый отчёт совета и архив вердиктов для сравнения идей."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from .orchestrator import Session

DECISION_LABELS = {
    "go": "Делать",
    "experiment": "Проверить экспериментом",
    "pivot": "Переделать",
    "kill": "Не делать",
}
SEVERITY_LABELS = {"high": "высокий", "medium": "средний", "low": "низкий"}


def _title(idea: str, limit: int = 80) -> str:
    first = idea.strip().splitlines()[0] if idea.strip() else "Без названия"
    return first if len(first) <= limit else first[: limit - 1] + "…"


def slugify(text: str, limit: int = 40) -> str:
    slug = re.sub(r"[^\w]+", "-", text.lower(), flags=re.UNICODE).strip("-")
    return slug[:limit].rstrip("-") or "idea"


def _score(value: int | None) -> str:
    return f"{value}/10" if value is not None else "—"


def render_markdown(session: Session) -> str:
    v = session.verdict or {}
    lines = [f"# Совет: {_title(session.idea)}", ""]
    lines += [f"_{session.started_at} · модель {session.model or 'по умолчанию'}_", ""]
    lines += ["> " + line for line in session.idea.splitlines()] + [""]

    if v:
        decision = DECISION_LABELS.get(v["decision"], v["decision"])
        lines += [f"## Вердикт: {v['score']}/10, {decision}", "", v["summary"], ""]
        if v["strongest_for"]:
            lines += ["### Сильные стороны", ""] + [f"- {s}" for s in v["strongest_for"]] + [""]
        if v["top_risks"]:
            lines += ["### Главные риски", ""]
            lines += [
                f"- **{SEVERITY_LABELS.get(r['severity'], r['severity'])}**: {r['risk']} "
                f"_({r['raised_by']})_"
                for r in v["top_risks"]
            ] + [""]
        if v["disagreements"]:
            lines += ["### Где совет разошёлся", ""] + [f"- {d}" for d in v["disagreements"]] + [""]
        e = v["next_experiment"]
        lines += [
            "### Следующий эксперимент",
            "",
            f"- **Гипотеза:** {e['hypothesis']}",
            f"- **Как проверить:** {e['how']}",
            f"- **Стоимость:** {e['cost']}",
            f"- **Критерий успеха:** {e['success_criterion']}",
            f"- **Срок:** {e['days']} дн.",
            "",
        ]

    rounds = sorted({o.round for o in session.opinions})
    if rounds:
        header = "| Участник | " + " | ".join(f"Раунд {n}" for n in rounds) + " |"
        lines += ["## Оценки участников", "", header, "|---" * (len(rounds) + 1) + "|"]
        by_role: dict[str, dict[int, int | None]] = {}
        names: dict[str, str] = {}
        for o in session.opinions:
            by_role.setdefault(o.role_id, {})[o.round] = o.score
            names[o.role_id] = o.role_name
        for role_id, scores in by_role.items():
            cells = " | ".join(_score(scores.get(n)) for n in rounds)
            lines.append(f"| {names[role_id]} | {cells} |")
        lines.append("")

    round_titles = {1: "Раунд 1: независимые мнения", 2: "Раунд 2: возражения"}
    for n in rounds:
        lines += [f"## {round_titles.get(n, f'Раунд {n}')}", ""]
        for o in session.round(n):
            lines += [
                f"<details><summary><b>{o.role_name}</b> · {_score(o.score)}</summary>",
                "",
                o.text,
                "",
                "</details>",
                "",
            ]
    return "\n".join(lines).rstrip() + "\n"


def save(session: Session, out_dir: Path) -> tuple[Path, Path]:
    """Сохраняет отчёт (.md) и протокол (.json) рядом, возвращает пути."""
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = session.started_at[:19].replace(":", "").replace("-", "")
    base = out_dir / f"{stamp}-{slugify(_title(session.idea))}"
    md_path, json_path = base.with_suffix(".md"), base.with_suffix(".json")
    md_path.write_text(render_markdown(session), encoding="utf-8")
    json_path.write_text(
        json.dumps(session.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return md_path, json_path


def load_archive(out_dir: Path) -> list[dict[str, Any]]:
    items = []
    for path in sorted(out_dir.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("verdict"):
            data["_path"] = str(path.with_suffix(".md"))
            items.append(data)
    return items


def render_leaderboard(items: list[dict[str, Any]]) -> str:
    if not items:
        return "Архив пуст: совет ещё не разбирал идей."
    rows = sorted(items, key=lambda d: (-d["verdict"]["score"], d["started_at"]))
    lines = ["| Оценка | Решение | Идея | Дата | Отчёт |", "|---|---|---|---|---|"]
    for d in rows:
        v = d["verdict"]
        lines.append(
            f"| {v['score']}/10 | {DECISION_LABELS.get(v['decision'], v['decision'])} "
            f"| {_title(d['idea'], 60)} | {d['started_at'][:10]} | {d['_path']} |"
        )
    return "\n".join(lines)
