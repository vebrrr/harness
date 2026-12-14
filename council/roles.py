"""Загрузка ролей совета из markdown-файлов с YAML-шапкой.

Каждая роль лежит в отдельном файле `roles/<id>.md`:

    ---
    id: skeptic
    name: Скептик
    order: 10
    effort: high            # low | medium | high | xhigh | max
    tools: [web_search]     # необязательно
    chair: false            # true только у председателя
    ---
    Текст промпта роли.

Чтобы добавить роль, достаточно положить новый файл: код менять не нужно.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import yaml

BUILTIN_ROLES_DIR = Path(__file__).parent / "roles"
SUPPORTED_TOOLS = {"web_search"}


@dataclass(frozen=True)
class Role:
    id: str
    name: str
    prompt: str
    order: int = 100
    effort: str = "high"
    tools: tuple[str, ...] = field(default_factory=tuple)
    chair: bool = False


def parse_role(text: str, source: str = "<string>") -> Role:
    if not text.startswith("---"):
        raise ValueError(f"{source}: роль должна начинаться с YAML-шапки '---'")
    try:
        _, header, body = text.split("---", 2)
    except ValueError as exc:
        raise ValueError(f"{source}: не найден конец YAML-шапки") from exc
    meta = yaml.safe_load(header) or {}
    for key in ("id", "name"):
        if not meta.get(key):
            raise ValueError(f"{source}: в шапке нет поля '{key}'")
    tools = tuple(meta.get("tools") or ())
    unknown = set(tools) - SUPPORTED_TOOLS
    if unknown:
        raise ValueError(f"{source}: неизвестные инструменты {sorted(unknown)}")
    return Role(
        id=str(meta["id"]),
        name=str(meta["name"]),
        prompt=body.strip(),
        order=int(meta.get("order", 100)),
        effort=str(meta.get("effort", "high")),
        tools=tools,
        chair=bool(meta.get("chair", False)),
    )


def load_roles(dirs: list[Path] | None = None) -> dict[str, Role]:
    """Загружает роли из встроенной папки и дополнительных папок.

    Роль из более поздней папки с тем же id заменяет встроенную,
    так что свои версии ролей можно держать вне пакета.
    """
    roles: dict[str, Role] = {}
    for directory in [BUILTIN_ROLES_DIR, *(dirs or [])]:
        for path in sorted(Path(directory).glob("*.md")):
            role = parse_role(path.read_text(encoding="utf-8"), str(path))
            roles[role.id] = role
    return roles


def split_roles(
    roles: dict[str, Role], selected: list[str] | None = None
) -> tuple[list[Role], Role]:
    """Возвращает (участники по порядку, председатель)."""
    chairs = [r for r in roles.values() if r.chair]
    if len(chairs) != 1:
        raise ValueError(f"Нужен ровно один председатель, найдено: {len(chairs)}")
    members = [r for r in roles.values() if not r.chair]
    if selected:
        missing = set(selected) - {r.id for r in members}
        if missing:
            raise ValueError(f"Нет таких ролей: {sorted(missing)}")
        members = [r for r in members if r.id in selected]
    if not members:
        raise ValueError("В совете нет ни одного участника")
    return sorted(members, key=lambda r: (r.order, r.id)), chairs[0]
