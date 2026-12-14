"""CLI совета.

    python -m council run "Идея одной строкой"
    python -m council run -f idea.md --roles skeptic,engineer --no-rebuttal
    echo "идея" | python -m council run
    python -m council roles
    python -m council list
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import load_roles, run_council, split_roles
from .llm import DEFAULT_MODEL, ClaudeLLM, CouncilError
from .report import load_archive, render_leaderboard, save

DEFAULT_OUT = Path("council_verdicts")


def _read_idea(args: argparse.Namespace) -> str:
    if args.file:
        return Path(args.file).read_text(encoding="utf-8")
    if args.idea:
        return " ".join(args.idea)
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise SystemExit("Передайте идею текстом, через -f файл или через stdin")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="council", description="Совет агентов для разбора идей")
    sub = parser.add_subparsers(dest="cmd", required=True)

    run = sub.add_parser("run", help="разобрать идею")
    run.add_argument("idea", nargs="*", help="текст идеи")
    run.add_argument("-f", "--file", help="файл с описанием идеи")
    run.add_argument("--roles", help="id участников через запятую (по умолчанию все)")
    run.add_argument("--roles-dir", action="append", default=[], help="папка со своими ролями")
    run.add_argument("--no-rebuttal", action="store_true", help="пропустить раунд возражений")
    run.add_argument("--model", default=DEFAULT_MODEL)
    run.add_argument("--out", type=Path, default=DEFAULT_OUT, help="куда сохранять вердикты")
    run.add_argument("--workers", type=int, default=4, help="сколько ролей опрашивать параллельно")

    roles_cmd = sub.add_parser("roles", help="показать роли")
    roles_cmd.add_argument("--roles-dir", action="append", default=[])

    lst = sub.add_parser("list", help="сравнить все разобранные идеи")
    lst.add_argument("--out", type=Path, default=DEFAULT_OUT)

    args = parser.parse_args(argv)

    if args.cmd == "list":
        print(render_leaderboard(load_archive(args.out)))
        return 0

    roles = load_roles([Path(d) for d in args.roles_dir])
    if args.cmd == "roles":
        for role in sorted(roles.values(), key=lambda r: (r.chair, r.order)):
            extra = " [председатель]" if role.chair else ""
            tools = f" инструменты: {', '.join(role.tools)}" if role.tools else ""
            print(f"{role.id:<12} {role.name}{extra}{tools}")
        return 0

    idea = _read_idea(args).strip()
    if not idea:
        raise SystemExit("Идея пустая")
    selected = [r.strip() for r in args.roles.split(",")] if args.roles else None
    members, chair = split_roles(roles, selected)
    try:
        session = run_council(
            idea,
            members,
            chair,
            ClaudeLLM(model=args.model),
            model=args.model,
            rebuttal=not args.no_rebuttal,
            workers=args.workers,
            on_progress=lambda msg: print(msg, file=sys.stderr),
        )
    except CouncilError as exc:
        print(f"Ошибка совета: {exc}", file=sys.stderr)
        return 1
    md_path, _ = save(session, args.out)
    v = session.verdict
    print(f"Вердикт: {v['score']}/10 ({v['decision']}). {v['summary']}")
    print(f"Отчёт: {md_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
