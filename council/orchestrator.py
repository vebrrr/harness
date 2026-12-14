"""Оркестратор совета: три раунда обсуждения одной идеи.

1. Независимые мнения: каждая роль пишет, не видя остальных.
2. Возражения: каждая роль читает мнения других и отвечает на них.
3. Вердикт: председатель сводит всё в оценку, риски и следующий эксперимент.
"""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from .llm import LLM, parse_json
from .roles import Role

SCORE_RE = re.compile(r"ОЦЕНКА:\s*(\d{1,2})\s*/\s*10", re.IGNORECASE)

COMMON_RULES = """Ты участник совета, который разбирает идеи (продукты, приложения, проекты).
У каждого участника своя роль, и ты отвечаешь строго из своей роли.
Пиши по-русски, по делу, без вступлений и вежливых формул. Используй markdown-заголовки и списки.
Не соглашайся ради согласия: если аргумент слабый, так и скажи.
Последней строкой ответа обязательно напиши оценку идеи с позиции твоей роли в формате:
ОЦЕНКА: N/10
где 1 означает «точно не делать», а 10 «делать немедленно»."""

DECISIONS = ["go", "experiment", "pivot", "kill"]

VERDICT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "score": {"type": "integer", "description": "Итоговая оценка от 1 до 10"},
        "decision": {"type": "string", "enum": DECISIONS},
        "summary": {"type": "string", "description": "Суть решения в 2–4 предложениях"},
        "strongest_for": {"type": "array", "items": {"type": "string"}},
        "top_risks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "risk": {"type": "string"},
                    "severity": {"type": "string", "enum": ["high", "medium", "low"]},
                    "raised_by": {"type": "string"},
                },
                "required": ["risk", "severity", "raised_by"],
                "additionalProperties": False,
            },
        },
        "disagreements": {"type": "array", "items": {"type": "string"}},
        "next_experiment": {
            "type": "object",
            "properties": {
                "hypothesis": {"type": "string"},
                "how": {"type": "string"},
                "cost": {"type": "string"},
                "success_criterion": {"type": "string"},
                "days": {"type": "integer"},
            },
            "required": ["hypothesis", "how", "cost", "success_criterion", "days"],
            "additionalProperties": False,
        },
    },
    "required": [
        "score",
        "decision",
        "summary",
        "strongest_for",
        "top_risks",
        "disagreements",
        "next_experiment",
    ],
    "additionalProperties": False,
}


@dataclass
class Opinion:
    role_id: str
    role_name: str
    round: int
    text: str
    score: int | None


@dataclass
class Session:
    idea: str
    started_at: str
    model: str
    opinions: list[Opinion] = field(default_factory=list)
    verdict: dict[str, Any] | None = None

    def round(self, n: int) -> list[Opinion]:
        return [o for o in self.opinions if o.round == n]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def extract_score(text: str) -> int | None:
    matches = SCORE_RE.findall(text)
    if not matches:
        return None
    score = int(matches[-1])
    return score if 1 <= score <= 10 else None


def _system(role: Role) -> str:
    return f"{COMMON_RULES}\n\n# Твоя роль: {role.name}\n\n{role.prompt}"


def _format_opinions(opinions: list[Opinion], exclude: str | None = None) -> str:
    parts = [
        f"## {o.role_name}\n\n{o.text}" for o in opinions if o.role_id != exclude
    ]
    return "\n\n---\n\n".join(parts)


def _ask(llm: LLM, role: Role, user: str, round_no: int) -> Opinion:
    text = llm.complete(_system(role), user, effort=role.effort, tools=role.tools)
    return Opinion(role.id, role.name, round_no, text, extract_score(text))


def _parallel(fn: Callable[[Role], Opinion], roles: list[Role], workers: int) -> list[Opinion]:
    with ThreadPoolExecutor(max_workers=max(1, min(workers, len(roles)))) as pool:
        return list(pool.map(fn, roles))


def run_council(
    idea: str,
    members: list[Role],
    chair: Role,
    llm: LLM,
    *,
    model: str = "",
    rebuttal: bool = True,
    workers: int = 4,
    on_progress: Callable[[str], None] | None = None,
) -> Session:
    """Проводит заседание совета по идее и возвращает полный протокол."""
    log = on_progress or (lambda _msg: None)
    session = Session(
        idea=idea.strip(),
        started_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        model=model,
    )

    log(f"Раунд 1: независимые мнения ({len(members)} участников)")
    first_prompt = (
        f"Идея на рассмотрение совета:\n\n<idea>\n{session.idea}\n</idea>\n\n"
        "Дай своё независимое мнение. Других участников ты пока не видишь."
    )
    session.opinions += _parallel(lambda r: _ask(llm, r, first_prompt, 1), members, workers)

    last_round = 1
    if rebuttal and len(members) > 1:
        log("Раунд 2: возражения")
        round1 = session.round(1)

        def rebut(role: Role) -> Opinion:
            own = next(o for o in round1 if o.role_id == role.id)
            prompt = (
                f"Идея:\n\n<idea>\n{session.idea}\n</idea>\n\n"
                f"Твоё мнение в первом раунде:\n\n<own>\n{own.text}\n</own>\n\n"
                f"Мнения остальных участников:\n\n<others>\n"
                f"{_format_opinions(round1, exclude=role.id)}\n</others>\n\n"
                "Теперь второй раунд. Со своей позиции:\n"
                "1. Оспорь самые слабые аргументы других участников, назови, чьи именно.\n"
                "2. Признай, если чей-то довод изменил твоё мнение, и объясни как.\n"
                "3. Не повторяй первый раунд, пиши только новое.\n"
                "В конце поставь обновлённую оценку."
            )
            return _ask(llm, role, prompt, 2)

        session.opinions += _parallel(rebut, members, workers)
        last_round = 2

    log("Раунд 3: вердикт председателя")
    transcript = "\n\n".join(
        f"# Раунд {n}\n\n{_format_opinions(session.round(n))}"
        for n in range(1, last_round + 1)
    )
    chair_prompt = (
        f"Идея:\n\n<idea>\n{session.idea}\n</idea>\n\n"
        f"Протокол обсуждения:\n\n<transcript>\n{transcript}\n</transcript>\n\n"
        "Вынеси вердикт совета. decision: go (делать), experiment (проверить дешёвым "
        "экспериментом), pivot (сильно переделать), kill (не делать). "
        "В raised_by укажи имя участника, который поднял риск. Все тексты по-русски."
    )
    chair_system = (
        "Ты председатель совета, который разбирает идеи. Пиши по-русски.\n\n"
        f"# Твоя роль: {chair.name}\n\n{chair.prompt}"
    )
    verdict = parse_json(
        llm.complete(chair_system, chair_prompt, effort=chair.effort, schema=VERDICT_SCHEMA)
    )
    verdict["score"] = max(1, min(10, int(verdict["score"])))
    session.verdict = verdict
    return session
