"""What the tab agent's model writes each step: one JSON object, checked here and turned into a command for the
extension's executor (protocol/agent.py).

The schema is flat (one object with optional fields, not a union) and uses only JSON-schema keywords every provider
can enforce (Claude structured outputs reject length and number bounds, for example): the limits are checked here, and
a bad answer goes back to the model with the reason (TabAgent repairs it at most twice).
"""

from __future__ import annotations

import json
import re
from typing import Any, Literal, get_args

from pydantic import BaseModel, ConfigDict, ValidationError, model_validator

from clicky.protocol.agent import (
    MAX_SCROLL,
    MAX_TEXT,
    MAX_WAIT_MS,
    AgentCommandBody,
    BackCommand,
    ClickCommand,
    HoverCommand,
    Key,
    KeyCommand,
    NavigateCommand,
    Observation,
    OpenTabCommand,
    ScrollCommand,
    SelectCommand,
    SwitchTabCommand,
    TypeCommand,
    WaitCommand,
)

ActionName = Literal["click", "type", "key", "scroll", "select", "hover", "navigate", "back", "open_tab", "switch_tab",
                     "wait", "ask_user", "done"]
ACTIONS: tuple[str, ...] = get_args(ActionName)
KEYS: tuple[str, ...] = get_args(Key)
_REF = re.compile(r"^e[1-9][0-9]{0,3}$")

ACTION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "why": {"type": "string", "description": "One short sentence the user sees: what this step does and why."},
        "action": {"type": "string", "enum": list(ACTIONS)},
        "ref": {"type": "string", "description": "Element id from the newest page, like e12."},
        "text": {"type": "string", "description": "type: the text to type."},
        "enter": {"type": "boolean", "description": "type: press Enter afterwards."},
        "clear": {"type": "boolean", "description": "type: replace what the field holds (default true)."},
        "key": {"type": "string", "enum": list(KEYS)},
        "dy": {"type": "integer", "description": "scroll: pixels, positive scrolls down."},
        "option": {"type": "string", "description": "select: the option's visible text."},
        "url": {"type": "string", "description": "navigate / open_tab: a full https URL."},
        "tab_id": {"type": "integer", "description": "switch_tab: a task tab's id."},
        "ms": {"type": "integer", "description": "wait: milliseconds, at most 5000."},
        "question": {"type": "string", "description": "ask_user: a yes/no question for the user."},
        "success": {"type": "boolean", "description": "done: whether the goal was reached."},
        "summary": {"type": "string", "description": "done: what you did, for the user, in one or two sentences."},
    },
    "required": ["why", "action"],
    "additionalProperties": False,
}


class ActionError(ValueError):
    """The model's answer can't be used; the message goes back to it."""


class Action(BaseModel):
    model_config = ConfigDict(extra="ignore")

    why: str = ""
    action: ActionName
    ref: str | None = None
    text: str | None = None
    enter: bool = False
    clear: bool = True
    key: Key | None = None
    dy: int | None = None
    option: str | None = None
    url: str | None = None
    tab_id: int | None = None
    ms: int | None = None
    question: str | None = None
    success: bool | None = None
    summary: str | None = None

    @model_validator(mode="after")
    def _complete(self) -> Action:
        self.why = " ".join(self.why.split())[:200]
        needs: dict[str, tuple[str, ...]] = {
            "click": ("ref",), "hover": ("ref",), "type": ("ref", "text"), "select": ("ref", "option"),
            "key": ("key",), "navigate": ("url",), "open_tab": ("url",), "switch_tab": ("tab_id",),
            "ask_user": ("question",), "done": ("success", "summary"),
        }
        missing = [name for name in needs.get(self.action, ()) if getattr(self, name) in (None, "")]
        if missing:
            raise ValueError(f"{self.action} needs {', '.join(missing)}")
        if self.ref is not None and not _REF.match(self.ref):
            raise ValueError(f"ref must be an element id like e12, not {self.ref!r}")
        if self.text is not None and len(self.text) > MAX_TEXT:
            raise ValueError(f"text is longer than {MAX_TEXT} characters")
        return self

    def line(self) -> str:
        """One line for the step history the model sees next time."""
        target = f" {self.ref}" if self.ref else ""
        match self.action:
            case "type":
                return f'type{target} "{_short(self.text)}"' + (" + Enter" if self.enter else "")
            case "key":
                return f"key {self.key}"
            case "scroll":
                return f"scroll{target} {self.dy or 600}"
            case "select":
                return f'select{target} "{_short(self.option)}"'
            case "navigate" | "open_tab":
                return f"{self.action} {self.url}"
            case "switch_tab":
                return f"switch_tab {self.tab_id}"
            case "wait":
                return f"wait {self.ms or 1000} ms"
            case "ask_user":
                return f'ask_user "{_short(self.question)}"'
            case _:
                return f"{self.action}{target}"


def _short(text: str | None, limit: int = 60) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def parse_action(text: str) -> Action:
    """The first JSON object in the model's answer (code fences and stray prose are tolerated)."""
    start = text.find("{")
    if start < 0:
        raise ActionError("Reply with one JSON object, nothing else.")
    try:
        raw, _end = json.JSONDecoder().raw_decode(text[start:])
    except json.JSONDecodeError as exc:
        raise ActionError(f"That was not valid JSON ({exc.msg}). Reply with one JSON object, nothing else.") from exc
    if not isinstance(raw, dict):
        raise ActionError("Reply with one JSON object, nothing else.")
    try:
        return Action.model_validate(raw)
    except ValidationError as exc:
        problems = "; ".join(_problem(error) for error in exc.errors()[:3])
        raise ActionError(f"That action is not valid: {problems}.") from exc


def _problem(error: Any) -> str:
    where = ".".join(str(part) for part in error.get("loc", ()) if part != "__root__")
    message = str(error.get("msg", "invalid")).removeprefix("Value error, ")
    return f"{where}: {message}" if where else message


def element_name(observation: Observation, ref: str) -> str:
    for mark in observation.page.elements:
        if mark.id == ref:
            return mark.name
    raise ActionError(f"There is no element {ref} on the page now; use an id from the newest page.")


def to_command(action: Action, observation: Observation) -> AgentCommandBody:
    """The extension's command for an action (not for ask_user / done, which the loop handles itself)."""
    obs_id = observation.obs_id
    if action.action in ("click", "type", "select", "hover"):
        assert action.ref is not None
        target = {"ref": action.ref, "obs_id": obs_id, "expect_name": element_name(observation, action.ref)[:200]}
        if action.action == "click":
            return ClickCommand(**target)
        if action.action == "hover":
            return HoverCommand(**target)
        if action.action == "select":
            return SelectCommand(**target, option=(action.option or "")[:200])
        return TypeCommand(**target, text=action.text or "", clear=action.clear, enter=action.enter)
    if action.action == "key":
        return KeyCommand(key=action.key or "Enter")
    if action.action == "scroll":
        if action.ref is not None:
            element_name(observation, action.ref)
        dy = max(-MAX_SCROLL, min(MAX_SCROLL, action.dy if action.dy is not None else 600))
        return ScrollCommand(ref=action.ref, obs_id=obs_id if action.ref else None, dy=dy)
    if action.action == "navigate":
        return NavigateCommand(url=_url(action.url))
    if action.action == "open_tab":
        return OpenTabCommand(url=_url(action.url))
    if action.action == "back":
        return BackCommand()
    if action.action == "switch_tab":
        return SwitchTabCommand(tab_id=max(0, action.tab_id or 0))
    if action.action == "wait":
        return WaitCommand(ms=max(0, min(MAX_WAIT_MS, action.ms if action.ms is not None else 1000)))
    raise ActionError(f"{action.action} is not a page action")


def _url(url: str | None) -> str:
    url = (url or "").strip()
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise ActionError("navigate and open_tab need a full http(s) URL.")
    return url[:2048]
