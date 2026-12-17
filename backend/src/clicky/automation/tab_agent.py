"""The tab agent: one action per step, decided by the agent model, performed by the extension in the user's tab.

    observe -> the model writes one JSON action (actions.py; repaired at most twice) -> the gate (gate.py) asks the
    user first when the step can't be undone -> the extension performs it (agent.command) -> the result and a fresh
    observation -> the next step ... -> done (or the step limit)

The model never sees more than the goal, a one-line history of its last steps and the newest page (fenced as
untrusted data, like every page). It never calls a tool, so a model that answers in text (the old failure) is just
asked again. The extension enforces its own rules on every command (approved sites only, task tabs only, never the
companion's UI or password fields); site errors come back as a question for the user (task.site.request).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import cache
from importlib import resources
from urllib.parse import urlsplit

from clicky.automation.actions import ACTION_SCHEMA, Action, ActionError, element_name, parse_action, to_command
from clicky.automation.gate import click_question, enter_question, frame_question
from clicky.brain.context import page_parts
from clicky.capabilities.base import ChatMessage, ChatRequest, ModelInfo, TextPart
from clicky.capabilities.fallback import complete_chat
from clicky.capabilities.registry import CapabilityChain, ChainMember
from clicky.protocol.agent import (
    AgentCommandBody,
    BackCommand,
    ClickCommand,
    KeyCommand,
    NavigateCommand,
    Observation,
    ObserveCommand,
    TypeCommand,
)
from clicky.protocol.events import AgentResult

log = logging.getLogger(__name__)

SendCommand = Callable[[AgentCommandBody], Awaitable[AgentResult]]
AskUser = Callable[[str], Awaitable[tuple[bool, str | None]]]       # -> (approved, the user's note)
AskSite = Callable[[str], Awaitable[bool]]                           # host -> allowed
OnStep = Callable[[int, str, Observation | None], None]              # step number, what it did, the page after


@dataclass(frozen=True)
class AgentLimits:
    max_steps: int = 30
    model_timeout_s: float = 60.0
    max_repairs: int = 2
    history: int = 6                 # past steps the model sees, one line each


class AgentStopped(Exception):
    """The task can't go on (the debugging connection was closed, the model keeps failing); the message says why."""


@cache
def _prompt(variant: str) -> str:
    return resources.files("clicky.automation").joinpath(f"prompts/agent_{variant}.md").read_text(encoding="utf-8")


def _host(url: str) -> str:
    return urlsplit(url).hostname or "this site"


class TabAgent:
    def __init__(self, chain: CapabilityChain, *, goal: str, start_url: str | None, send: SendCommand,
                 ask_user: AskUser, ask_site: AskSite, on_step: OnStep, limits: AgentLimits | None = None) -> None:
        self._chain = chain
        self._goal = goal
        self._start_url = start_url
        self._send = send
        self._ask_user = ask_user
        self._ask_site = ask_site
        self._on_step = on_step
        self._limits = limits or AgentLimits()
        self._history: list[str] = []
        self._approved = 0              # an approved ask_user covers the next gated step once
        self.asked: list[str] = []      # gate questions (logs, tests)

    async def run(self) -> tuple[bool, str]:
        """(success, summary for the user)."""
        observation = await self._observe()
        if self._start_url and urlsplit(self._start_url)[:3] != urlsplit(observation.page.url)[:3]:
            outcome, observation = await self._perform(NavigateCommand(url=self._start_url), observation)
            self._history.append(f"0. opened {self._start_url} -> {outcome}")
        for n in range(1, self._limits.max_steps + 1):
            action = await self._decide(observation)
            if action.action == "done":
                return bool(action.success), (action.summary or "Done.").strip()[:2000]
            outcome, observation = await self._act(action, observation)
            self._history.append(f"{n}. {action.line()} -> {outcome}")
            log.info("tab agent step %d: %s -> %s", n, action.action, outcome.split(":")[0])
            self._on_step(n, action.why or action.line(), observation)
        return False, f"I stopped after {self._limits.max_steps} steps without finishing. Tell me how to go on."

    # ------------------------------------------------------------------------------------------------ the model

    def _request(self, member: ChainMember, observation: Observation, repairs: list[tuple[str, str]]) -> ChatRequest:
        info = member.provider.info() if member.provider is not None else ModelInfo(name="unknown")   # type: ignore[attr-defined]
        variant = "full" if info.prompt == "full" else "compact"
        history = self._history[-self._limits.history:]
        lines = [f"Goal: {self._goal}", "", "Steps so far:" if history else "No steps yet.", *history, ""]
        focus = observation.focus
        if focus.ref:
            labels = f"; its form's submit buttons: {', '.join(focus.form_submit_labels)}" \
                if focus.form_submit_labels else ""
            lines.append(f"Focused: {focus.ref} ({focus.kind}){labels}")
        if observation.tabs:
            lines.append("Task tabs: " + "; ".join(
                f"{tab.tab_id}{' (this one)' if tab.tab_id == observation.tab_id else ''} {tab.title[:60]}"
                for tab in observation.tabs))
        if observation.dialog is not None:
            lines.append(f"A {observation.dialog.type} dialog is open (only the user can close it): "
                         f"\"{observation.dialog.message[:200]}\"")
        lines.append("What is your next action? Reply with one JSON object.")
        page = observation.page if info.vision else observation.page.model_copy(update={"screenshot": None})
        user = ChatMessage("user", (*page_parts(page, info), TextPart("\n".join(lines))))
        messages = [user]
        for answer, problem in repairs:              # a bad answer and why: the model tries again
            messages += [ChatMessage("assistant", (TextPart(answer[:4000]),)),
                         ChatMessage("user", (TextPart(f"{problem} Reply with one JSON object only."),))]
        return ChatRequest(system=_prompt(variant), messages=tuple(messages), max_tokens=800, purpose="agent",
                           json_schema=ACTION_SCHEMA)

    async def _decide(self, observation: Observation) -> Action:
        repairs: list[tuple[str, str]] = []
        while True:
            text, _outcome = await asyncio.wait_for(
                complete_chat(self._chain, lambda member: self._request(member, observation, repairs)),
                self._limits.model_timeout_s)
            try:
                action = parse_action(text)
                if action.ref is not None and action.action not in ("done", "ask_user"):
                    element_name(observation, action.ref)
                return action
            except ActionError as exc:
                if len(repairs) >= self._limits.max_repairs:
                    raise AgentStopped("The agent model kept giving answers I couldn't use, so I stopped.") from exc
                log.info("tab agent: repairing an unusable answer (%s)", str(exc)[:120])
                repairs.append((text, str(exc)))

    # ------------------------------------------------------------------------------------------------ acting

    async def _observe(self) -> Observation:
        result = await self._send(ObserveCommand())
        if result.observation is None:
            raise AgentStopped(self._why_stopped(result) or "I couldn't see the page, so I stopped.")
        return result.observation

    async def _act(self, action: Action, observation: Observation) -> tuple[str, Observation]:
        host = _host(observation.page.url)
        if action.action == "ask_user":
            approved, note = await self._ask_user(action.question or "Go on?")
            if approved:
                self._approved = 1
            return ("the user said yes" if approved else "the user said no") + (f": {note}" if note else ""), \
                observation
        try:
            command = to_command(action, observation)
        except ActionError as exc:
            return f"not done: {exc}", observation
        if isinstance(command, TypeCommand) and command.enter and observation.focus.ref != command.ref:
            # Enter is judged by the field it lands in: type first, then gate the Enter on the new focus.
            outcome, observation = await self._perform(replace_command(command, enter=False), observation)
            if not outcome.startswith("ok"):
                return outcome, observation
            command = KeyCommand(key="Enter")
        question = self._question(command, observation, host)
        if question is not None:
            if self._approved:
                self._approved -= 1
            else:
                self.asked.append(question)
                approved, note = await self._ask_user(question)
                if not approved:
                    reason = f" ({note})" if note else ""
                    return (f"not done: the user did not approve it{reason}. Don't try it again or another way: "
                            "finish now and say what you did."), observation
        return await self._perform(command, observation)

    @staticmethod
    def _question(command: AgentCommandBody, observation: Observation, host: str) -> str | None:
        if isinstance(command, ClickCommand):
            return click_question(command.expect_name, host)
        if isinstance(command, KeyCommand) and command.key == "Enter":
            return enter_question(observation.focus, host)
        if isinstance(command, TypeCommand) and command.enter:
            return enter_question(observation.focus, host)
        return None

    async def _perform(self, command: AgentCommandBody, observation: Observation) -> tuple[str, Observation]:
        """Send one command, deal with the errors that need the user, and return (outcome line, newest page)."""
        result = await self._send(command)
        if result.error in ("site_not_allowed", "left_approved_sites") and result.host:
            allowed = await self._ask_site(result.host)
            if not allowed:
                if result.error == "left_approved_sites":
                    back = await self._send(BackCommand())
                    return (f"not done: the tab went to {result.host}, which the user didn't allow, so I went back",
                            back.observation or await self._observe())
                return f"not done: the user didn't allow {result.host}", observation
            result = await self._send(command) if result.error == "site_not_allowed" else await self._send(
                ObserveCommand())
        elif result.error == "refused" and (result.detail or "") == "frame" and isinstance(command, ClickCommand):
            approved, _note = await self._ask_user(frame_question(_host(observation.page.url)))
            if not approved:
                return "not done: the user didn't want me to click inside the embedded frame", observation
            result = await self._send(command.model_copy(update={"allow_frame": True}))
        stopped = self._why_stopped(result)
        if stopped:
            raise AgentStopped(stopped)
        after = result.observation or observation
        if result.ok:
            moved = f" (now on {after.page.url[:200]})" if after.page.url != observation.page.url else ""
            return f"ok{moved}", after
        hints = {
            "stale_ref": "the page changed; use an id from the newest page",
            "target_changed": "that element changed; look at the newest page again",
            "not_found": "that element isn't on the page now",
            "covered": "something is covering that element (close the popup first?)",
            "not_task_tab": "that tab isn't one of the task's tabs",
            "refused": "that isn't allowed",
            "dialog_open": "a dialog is open; only the user can close it",
        }
        detail = f" ({result.detail[:120]})" if result.detail else ""
        return f"not done: {hints.get(result.error or '', 'it did not work')}{detail}", after

    @staticmethod
    def _why_stopped(result: AgentResult) -> str | None:
        if result.error == "detached":
            return "Chrome's debugging connection to the tab was closed, so I stopped."
        return None


def replace_command(command: TypeCommand, **changes: object) -> TypeCommand:
    return command.model_copy(update=changes)


__all__ = ["AgentLimits", "AgentStopped", "TabAgent"]
