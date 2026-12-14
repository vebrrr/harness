"""Совет агентов: несколько ролей разбирают идею и выносят вердикт.

Пример из кода харнеса:

    from council import ClaudeLLM, load_roles, run_council, split_roles
    from council.report import render_markdown, save

    members, chair = split_roles(load_roles())
    session = run_council("Приложение для ...", members, chair, ClaudeLLM())
    print(render_markdown(session))
"""

from .llm import ClaudeLLM, CouncilError
from .orchestrator import Opinion, Session, run_council
from .roles import Role, load_roles, split_roles

__all__ = [
    "ClaudeLLM",
    "CouncilError",
    "Opinion",
    "Role",
    "Session",
    "load_roles",
    "run_council",
    "split_roles",
]
