"""Тонкая обёртка над Claude API, которую используют все роли совета."""

from __future__ import annotations

import json
from typing import Any, Protocol

import anthropic

DEFAULT_MODEL = "claude-opus-5-5"
FALLBACK_BETA = "server-side-fallback-2026-07-01"
MAX_PAUSE_CONTINUATIONS = 5

TOOL_DEFINITIONS: dict[str, dict[str, Any]] = {
    "web_search": {"type": "web_search_20260318", "name": "web_search", "max_uses": 8},
}


class CouncilError(RuntimeError):
    pass


class LLM(Protocol):
    def complete(
        self,
        system: str,
        user: str,
        *,
        effort: str = "high",
        tools: tuple[str, ...] = (),
        schema: dict[str, Any] | None = None,
    ) -> str: ...


class ClaudeLLM:
    """Вызов Claude: одна роль = один запрос (плюс продолжения после pause_turn).

    Отказы модели по безопасности перехватываются серверным fallback
    (`fallbacks="default"`), поэтому совет не обрывается на середине.
    """

    def __init__(
        self,
        client: anthropic.Anthropic | None = None,
        model: str = DEFAULT_MODEL,
        max_tokens: int = 16000,
    ) -> None:
        self.client = client or anthropic.Anthropic()
        self.model = model
        self.max_tokens = max_tokens

    def complete(
        self,
        system: str,
        user: str,
        *,
        effort: str = "high",
        tools: tuple[str, ...] = (),
        schema: dict[str, Any] | None = None,
    ) -> str:
        output_config: dict[str, Any] = {"effort": effort}
        if schema is not None:
            output_config["format"] = {"type": "json_schema", "schema": schema}
        params: dict[str, Any] = {
            "model": self.model,
            "max_tokens": self.max_tokens,
            "system": system,
            "output_config": output_config,
            "betas": [FALLBACK_BETA],
            "fallbacks": "default",
        }
        if tools:
            params["tools"] = [TOOL_DEFINITIONS[t] for t in tools]

        messages: list[dict[str, Any]] = [{"role": "user", "content": user}]
        response = None
        for _ in range(MAX_PAUSE_CONTINUATIONS + 1):
            response = self.client.beta.messages.create(messages=messages, **params)
            if response.stop_reason != "pause_turn":
                break
            # Серверный инструмент (веб-поиск) поставил ход на паузу: продолжаем.
            messages = [*messages, {"role": "assistant", "content": response.content}]
        assert response is not None

        if response.stop_reason == "refusal":
            details = getattr(response, "stop_details", None)
            category = getattr(details, "category", None)
            raise CouncilError(f"Модель отказалась отвечать (категория: {category})")
        if response.stop_reason == "max_tokens":
            raise CouncilError("Ответ обрезан по max_tokens, увеличьте лимит")

        text = "".join(b.text for b in response.content if b.type == "text").strip()
        if not text:
            raise CouncilError(f"Пустой ответ (stop_reason={response.stop_reason})")
        return text


def parse_json(text: str) -> dict[str, Any]:
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise CouncilError(f"Председатель вернул некорректный JSON: {exc}") from exc
