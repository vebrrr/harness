import json
import threading
from types import SimpleNamespace

import pytest

from council import load_roles, run_council, split_roles
from council.__main__ import main
from council.llm import ClaudeLLM, CouncilError
from council.orchestrator import extract_score
from council.report import load_archive, render_leaderboard, render_markdown, save
from council.roles import parse_role

VERDICT = {
    "score": 6,
    "decision": "experiment",
    "summary": "Идея интересная, но спрос не доказан.",
    "strongest_for": ["Нет прямых конкурентов"],
    "top_risks": [{"risk": "Люди бросят через неделю", "severity": "high", "raised_by": "Скептик"}],
    "disagreements": ["Инженер считает MVP простым, Скептик нет"],
    "next_experiment": {
        "hypothesis": "Люди надиктуют хотя бы 3 идеи за неделю",
        "how": "Ярлык на часах + бот в Telegram",
        "cost": "2 вечера",
        "success_criterion": "5 из 10 тестеров",
        "days": 7,
    },
}


class FakeLLM:
    def __init__(self):
        self.calls = []
        self.lock = threading.Lock()

    def complete(self, system, user, *, effort="high", tools=(), schema=None):
        with self.lock:
            self.calls.append(SimpleNamespace(system=system, user=user, effort=effort, tools=tools, schema=schema))
        if schema is not None:
            return json.dumps(VERDICT, ensure_ascii=False)
        role = system.split("# Твоя роль: ")[1].splitlines()[0]
        n = 2 if "второй раунд" in user else 1
        return f"Мнение роли {role}, раунд {n}.\n\nОЦЕНКА: {n + 3}/10"


def test_builtin_roles_load():
    roles = load_roles()
    members, chair = split_roles(roles)
    assert chair.id == "chair"
    assert [m.id for m in members] == ["skeptic", "researcher", "engineer", "growth", "user"]
    assert roles["researcher"].tools == ("web_search",)


def test_parse_role_rejects_unknown_tool():
    with pytest.raises(ValueError, match="неизвестные инструменты"):
        parse_role("---\nid: x\nname: X\ntools: [bash]\n---\ntext")


def test_split_roles_validates_selection():
    with pytest.raises(ValueError, match="Нет таких ролей"):
        split_roles(load_roles(), ["nobody"])


def test_custom_roles_dir_overrides_and_adds(tmp_path):
    (tmp_path / "skeptic.md").write_text("---\nid: skeptic\nname: Злой скептик\n---\nБудь злее.", encoding="utf-8")
    (tmp_path / "lawyer.md").write_text("---\nid: lawyer\nname: Юрист\norder: 60\n---\nПроверь риски.", encoding="utf-8")
    roles = load_roles([tmp_path])
    assert roles["skeptic"].name == "Злой скептик"
    assert "lawyer" in roles


@pytest.mark.parametrize(
    "text,expected",
    [("...\nОЦЕНКА: 7/10", 7), ("оценка: 3 / 10", 3), ("ОЦЕНКА: 2/10\nОЦЕНКА: 9/10", 9), ("без оценки", None), ("ОЦЕНКА: 42/10", None)],
)
def test_extract_score(text, expected):
    assert extract_score(text) == expected


def test_round_one_is_independent_and_round_two_sees_others():
    llm = FakeLLM()
    members, chair = split_roles(load_roles(), ["skeptic", "engineer"])
    session = run_council("Идея: заметки на часах", members, chair, llm)

    round1 = [c for c in llm.calls if c.schema is None and "второй раунд" not in c.user]
    round2 = [c for c in llm.calls if c.schema is None and "второй раунд" in c.user]
    assert len(round1) == 2 and len(round2) == 2
    for call in round1:
        assert "Мнение роли" not in call.user  # никто не видит чужих мнений
    skeptic_r2 = next(c for c in round2 if "Скептик" in c.system)
    assert "Мнение роли Инженер, раунд 1" in skeptic_r2.user
    assert "<own>\nМнение роли Скептик, раунд 1" in skeptic_r2.user

    assert [o.score for o in session.round(1)] == [4, 4]
    assert [o.score for o in session.round(2)] == [5, 5]
    assert session.verdict["score"] == 6
    chair_call = llm.calls[-1]
    assert chair_call.schema is not None and "# Раунд 2" in chair_call.user


def test_no_rebuttal_skips_round_two():
    llm = FakeLLM()
    members, chair = split_roles(load_roles())
    session = run_council("Идея", members, chair, llm, rebuttal=False)
    assert session.round(2) == []
    assert len(llm.calls) == len(members) + 1


def test_report_and_archive(tmp_path):
    members, chair = split_roles(load_roles(), ["skeptic", "user"])
    session = run_council("Заметки на часах перед сном\nподробности", members, chair, FakeLLM())
    md = render_markdown(session)
    assert "## Вердикт: 6/10, Проверить экспериментом" in md
    assert "| Скептик | 4/10 | 5/10 |" in md
    md_path, json_path = save(session, tmp_path)
    assert md_path.exists() and json_path.exists()
    board = render_leaderboard(load_archive(tmp_path))
    assert "| 6/10 | Проверить экспериментом | Заметки на часах перед сном |" in board


def _response(stop_reason, text="ok", content=None):
    blocks = content if content is not None else [SimpleNamespace(type="text", text=text)]
    return SimpleNamespace(stop_reason=stop_reason, content=blocks, stop_details=None)


class FakeClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self._create))

    def _create(self, **kwargs):
        self.requests.append(kwargs)
        return self.responses.pop(0)


def test_claude_llm_request_shape_and_pause_turn():
    paused = [SimpleNamespace(type="server_tool_use")]
    client = FakeClient([_response("pause_turn", content=paused), _response("end_turn", "готово")])
    llm = ClaudeLLM(client=client)
    assert llm.complete("sys", "idea", effort="medium", tools=("web_search",)) == "готово"
    first, second = client.requests
    assert first["model"] == "claude-opus-5-5"
    assert first["fallbacks"] == "default"
    assert first["output_config"] == {"effort": "medium"}
    assert first["tools"][0]["type"] == "web_search_20260318"
    assert "thinking" not in first
    assert second["messages"][-1] == {"role": "assistant", "content": paused}


def test_claude_llm_raises_on_refusal_and_truncation():
    with pytest.raises(CouncilError, match="отказалась"):
        ClaudeLLM(client=FakeClient([_response("refusal")])).complete("s", "u")
    with pytest.raises(CouncilError, match="max_tokens"):
        ClaudeLLM(client=FakeClient([_response("max_tokens")])).complete("s", "u")


def test_claude_llm_schema_goes_to_output_config():
    client = FakeClient([_response("end_turn", "{}")])
    ClaudeLLM(client=client).complete("s", "u", schema={"type": "object"})
    assert client.requests[0]["output_config"]["format"] == {"type": "json_schema", "schema": {"type": "object"}}


def test_cli_roles_and_empty_list(tmp_path, capsys):
    assert main(["roles"]) == 0
    assert "skeptic" in capsys.readouterr().out
    assert main(["list", "--out", str(tmp_path)]) == 0
    assert "Архив пуст" in capsys.readouterr().out
