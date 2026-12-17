"""Browser tasks with the tab agent: the gate, the model's actions, the agent loop (with a scripted model and a fake
tab), the task manager (consent, questions, sites, stop) and a whole task over the wire on the fake profile."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from clicky.automation import tab_agent
from clicky.automation.actions import ACTION_SCHEMA, ActionError, parse_action, to_command
from clicky.automation.gate import click_question, enter_question, irreversible
from clicky.automation.tab_agent import AgentLimits, AgentStopped, TabAgent
from clicky.automation.tasks import TaskManager
from clicky.brain.directives import TaskRequest
from clicky.capabilities.base import ModelInfo
from clicky.capabilities.registry import build_capabilities
from clicky.protocol.agent import (
    AgentCommandBody,
    BackCommand,
    ClickCommand,
    FocusInfo,
    KeyCommand,
    NavigateCommand,
    Observation,
    TypeCommand,
)
from clicky.protocol.events import (
    AgentCommand,
    AgentResult,
    ConsentResponse,
    Event,
    TaskCancel,
    TaskConfirmRequest,
    TaskConfirmResponse,
    TaskDone,
    TaskSiteRequest,
    TaskSiteResponse,
    TaskStarted,
    TaskStep,
)
from clicky.protocol.page import ElementMark, PageContext, Viewport
from tests.conftest import ORIGIN, hello, make_settings

SHOP = "https://shop.test/mugs"


def page(*elements: tuple[str, str, str], url: str = SHOP) -> PageContext:
    return PageContext(url=url, title="Mug shop", viewport=Viewport(width=1280, height=800),
                       elements=[ElementMark(id=ref, role=role, name=name, bbox=(10, 10 + 40 * i, 100, 30))
                                 for i, (ref, role, name) in enumerate(elements)])


def observation(n: int = 1, *elements: tuple[str, str, str], focus: FocusInfo | None = None,
                url: str = SHOP) -> Observation:
    elements = elements or (("e1", "searchbox", "Search"), ("e2", "button", "Add to cart"),
                            ("e3", "button", "Place order"))
    return Observation(obs_id=f"o{n}", tab_id=7, page=page(*elements, url=url), focus=focus or FocusInfo())


# ------------------------------------------------------------------------------------------------- the gate


def test_the_gate_recognises_irreversible_steps() -> None:
    for label in ["Place order", "PLACE MY ORDER", "Buy now", "Pay $12.00", "Confirm and pay", "Send message",
                  "Delete account", "Book now", "Subscribe", "Complete purchase", "Post"]:
        assert irreversible(label), label
    for label in ["Add to cart", "View cart", "Search", "Next", "Continue shopping", "Sign in", "Remove from cart",
                  "Postcode", "Checkout"]:
        assert not irreversible(label), label
    assert click_question("Place  order", "shop.test") == "Click “Place order” on shop.test?"
    assert click_question("Add to cart", "shop.test") is None
    # Enter: judged by the field it lands in.
    assert enter_question(FocusInfo(ref="e4", kind="field", form_submit_labels=["Place order"]), "shop.test") == \
        "Press Enter to submit “Place order” on shop.test?"
    assert enter_question(FocusInfo(ref="e1", kind="search", form_submit_labels=["Search"]), "shop.test") is None
    assert enter_question(FocusInfo(ref="e9", kind="message"), "chat.test") == \
        "Press Enter to send what I typed on chat.test?"
    assert enter_question(None, "x.test") == "Press Enter on x.test? (I couldn't tell what it would submit.)"


# --------------------------------------------------------------------------------------------- the actions


def test_actions_are_parsed_tolerantly_and_checked() -> None:
    action = parse_action('Sure:\n```json\n{"why": "Adding it", "action": "click", "ref": "e2"}\n```')
    assert (action.action, action.ref, action.why) == ("click", "e2", "Adding it")
    for bad, reason in [("I will click the button.", "one JSON object"),
                        ('{"why": "x", "action": "click"}', "click needs ref"),
                        ('{"why": "x", "action": "fly"}', "action"),
                        ('{"why": "x", "action": "click", "ref": "button 2"}', "element id"),
                        ('{"why": "x", "action": "done", "summary": "ok"}', "done needs success")]:
        with pytest.raises(ActionError, match=reason):
            parse_action(bad)
    command = to_command(parse_action('{"why": "w", "action": "type", "ref": "e1", "text": "blue mug"}'),
                         observation(4))
    assert command == TypeCommand(ref="e1", obs_id="o4", expect_name="Search", text="blue mug")
    with pytest.raises(ActionError, match="no element e9"):
        to_command(parse_action('{"why": "w", "action": "click", "ref": "e9"}'), observation())
    with pytest.raises(ActionError, match="full http"):
        to_command(parse_action('{"why": "w", "action": "navigate", "url": "javascript:alert(1)"}'), observation())


def test_the_action_schema_uses_only_keywords_every_provider_enforces() -> None:
    forbidden = {"minLength", "maxLength", "minimum", "maximum", "pattern", "oneOf", "not", "multipleOf"}

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            assert not forbidden & set(node), node
            if node.get("type") == "object":
                assert node.get("additionalProperties") is False
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(ACTION_SCHEMA)


# ------------------------------------------------------------------------------------------- the agent loop


class Tab:
    """A fake tab: answers each command with a fresh observation, or a scripted error."""

    def __init__(self, errors: dict[int, AgentResult] | None = None) -> None:
        self.commands: list[AgentCommandBody] = []
        self.errors = errors or {}
        self.focus = FocusInfo()

    async def __call__(self, command: AgentCommandBody) -> AgentResult:
        self.commands.append(command)
        n = len(self.commands)
        if n in self.errors:
            return self.errors[n]
        if isinstance(command, TypeCommand):
            self.focus = FocusInfo(ref=command.ref, kind="search", form_submit_labels=["Search"])
        return AgentResult(task_id="t" * 10, command_id=f"c{n}", ok=True,
                           observation=observation(n, focus=self.focus))


def run_agent(monkeypatch, answers: list[str], tab: Tab, *, user: list[bool] | None = None,
              sites: list[bool] | None = None, start_url: str | None = None, steps: int = 30):
    """Run a TabAgent whose model answers `answers` in turn; returns (result or exception, agent, asked, prompts)."""
    pending = list(answers)
    prompts: list[str] = []
    member = SimpleNamespace(provider=SimpleNamespace(info=lambda: ModelInfo(name="t", prompt="full")))

    async def complete_chat(chain: Any, builder: Any) -> tuple[str, Any]:
        request = builder(member)
        prompts.append(request.messages[-1].parts[-1].text)
        assert request.json_schema == ACTION_SCHEMA and request.purpose == "agent"
        return pending.pop(0), None

    monkeypatch.setattr(tab_agent, "complete_chat", complete_chat)
    asked: list[str] = []
    replies = list(user or [])
    site_replies = list(sites or [])

    async def ask_user(question: str) -> tuple[bool, str | None]:
        asked.append(question)
        return replies.pop(0), None

    async def ask_site(host: str) -> bool:
        asked.append(f"site {host}")
        return site_replies.pop(0)

    steps_seen: list[str] = []
    agent = TabAgent(None, goal="Buy the blue mug", start_url=start_url, send=tab, ask_user=ask_user,  # type: ignore[arg-type]
                     ask_site=ask_site, on_step=lambda n, text, obs: steps_seen.append(text),
                     limits=AgentLimits(max_steps=steps))

    async def go() -> Any:
        try:
            return await agent.run()
        except AgentStopped as exc:
            return exc

    return asyncio.run(go()), agent, asked, prompts


def act(action: str, **fields: Any) -> str:
    return json.dumps({"why": f"{action} step", "action": action, **fields})


def test_an_approved_question_covers_the_next_irreversible_click(monkeypatch) -> None:
    tab = Tab()
    result, _agent, asked, prompts = run_agent(monkeypatch, [
        act("type", ref="e1", text="blue mug"), act("click", ref="e2"),
        act("ask_user", question="Order the mug for $12?"), act("click", ref="e3"),
        act("done", success=True, summary="Ordered.")], tab, user=[True])
    assert result == (True, "Ordered.")
    assert asked == ["Order the mug for $12?"]                         # the gate did not ask again
    assert [type(c).__name__ for c in tab.commands] == ["ObserveCommand", "TypeCommand", "ClickCommand",
                                                        "ClickCommand"]
    assert tab.commands[3] == ClickCommand(ref="e3", obs_id="o3", expect_name="Place order")
    assert "1. type e1 \"blue mug\" -> ok" in prompts[-1] and "Goal: Buy the blue mug" in prompts[0]


def test_the_gate_asks_before_an_irreversible_click_and_a_no_stops_it(monkeypatch) -> None:
    tab = Tab()
    result, _agent, asked, prompts = run_agent(monkeypatch, [
        act("click", ref="e3"), act("done", success=False, summary="You said no.")], tab, user=[False])
    assert result == (False, "You said no.") and asked == ["Click “Place order” on shop.test?"]
    assert len(tab.commands) == 1                                         # the click never happened
    assert "the user did not approve it" in prompts[-1]


def test_enter_after_typing_is_judged_by_the_field_it_lands_in(monkeypatch) -> None:
    tab = Tab()
    tab.errors = {}
    result, _agent, asked, _prompts = run_agent(monkeypatch, [
        act("type", ref="e1", text="blue mug", enter=True), act("done", success=True, summary="Searched.")], tab)
    assert result == (True, "Searched.") and asked == []
    assert tab.commands[1] == TypeCommand(ref="e1", obs_id="o1", expect_name="Search", text="blue mug", enter=False)
    assert tab.commands[2] == KeyCommand(key="Enter")                     # a search box: Enter goes ahead


def test_bad_answers_are_repaired_twice_then_the_task_stops(monkeypatch) -> None:
    result, _agent, _asked, prompts = run_agent(monkeypatch, [
        "I'll search for it.", act("click", ref="e9"), act("done", success=True, summary="ok")], Tab())
    assert result == (True, "ok") and len(prompts) == 3
    result, *_ = run_agent(monkeypatch, ["nope", "nope", "nope"], Tab())
    assert isinstance(result, AgentStopped) and "kept giving answers" in str(result)


def test_a_new_site_is_asked_about_and_leaving_the_approved_sites_goes_back(monkeypatch) -> None:
    tab = Tab(errors={2: AgentResult(task_id="t" * 10, command_id="c2", ok=False, error="site_not_allowed",
                                     host="pay.test"),
                      4: AgentResult(task_id="t" * 10, command_id="c4", ok=False, error="left_approved_sites",
                                     host="evil.test")})
    _result, _agent, asked, prompts = run_agent(monkeypatch, [
        act("navigate", url="https://pay.test/checkout"), act("click", ref="e2"),
        act("done", success=True, summary="ok")], tab, sites=[True, False])
    assert asked == ["site pay.test", "site evil.test"]
    assert isinstance(tab.commands[2], NavigateCommand)                    # allowed: the same command again
    assert isinstance(tab.commands[4], BackCommand)                        # not allowed: back to where it was
    assert "which the user didn't allow, so I went back" in prompts[-1]


def test_a_frame_needs_the_users_ok_and_a_closed_debugger_stops_the_task(monkeypatch) -> None:
    tab = Tab(errors={2: AgentResult(task_id="t" * 10, command_id="c2", ok=False, error="refused", detail="frame")})
    result, _agent, asked, _prompts = run_agent(monkeypatch, [
        act("click", ref="e2"), act("done", success=True, summary="ok")], tab, user=[True])
    assert asked[0].startswith("Click inside an embedded frame") and tab.commands[2].allow_frame  # type: ignore[union-attr]
    tab = Tab(errors={2: AgentResult(task_id="t" * 10, command_id="c2", ok=False, error="detached")})
    result, *_ = run_agent(monkeypatch, [act("click", ref="e2")], tab)
    assert isinstance(result, AgentStopped) and "debugging connection" in str(result)


def test_the_start_url_is_opened_first_and_the_step_limit_ends_the_task(monkeypatch) -> None:
    tab = Tab()
    result, *_ = run_agent(monkeypatch, [act("wait", ms=10)] * 3, tab, start_url="https://shop.test/start",
                           steps=3)
    assert tab.commands[1] == NavigateCommand(url="https://shop.test/start")
    assert result[0] is False and "after 3 steps" in result[1]


# -------------------------------------------------------------------------------------------- the manager


class Recorder:
    def __init__(self) -> None:
        self.events: list[Event] = []
        self.arrived = asyncio.Event()

    def __call__(self, event: Event) -> None:
        self.events.append(event)
        self.arrived.set()

    async def next(self, kind: type[Event], timeout: float = 15.0) -> Any:
        async with asyncio.timeout(timeout):
            while True:
                for event in self.events:
                    if isinstance(event, kind):
                        self.events.remove(event)
                        return event
                self.arrived.clear()
                await self.arrived.wait()


class ShopTab:
    """The extension's side for the manager tests: answers agent.command with a page that changes as it is used."""

    def __init__(self, manager: TaskManager, recorder: Recorder) -> None:
        self.manager, self.recorder = manager, recorder
        self.n = 0
        self.ordered = False

    async def serve(self, until: type[Event] = TaskDone) -> list[AgentCommandBody]:
        """Answer commands until an `until` event is out (it stays in the recorder for the test to read)."""
        commands: list[AgentCommandBody] = []
        async with asyncio.timeout(15):
            while True:
                event = next((e for e in self.recorder.events if isinstance(e, AgentCommand)), None)
                if event is not None:
                    self.recorder.events.remove(event)
                    commands.append(event.command)
                    self.n += 1
                    if isinstance(event.command, ClickCommand) and event.command.expect_name == "Place order":
                        self.ordered = True
                    self.manager.on_result(AgentResult(task_id=event.task_id, command_id=event.command_id,
                                                       ok=True, observation=observation(self.n)))
                    continue
                if any(isinstance(e, until) for e in self.recorder.events):
                    return commands
                self.recorder.arrived.clear()
                await self.recorder.arrived.wait()


async def manager() -> tuple[TaskManager, Recorder]:
    settings = make_settings()
    caps = await build_capabilities(settings)
    recorder = Recorder()
    return TaskManager(caps, settings, recorder), recorder


REQUEST = TaskRequest(goal="Add the Blue Mug to my cart and order it", start_url=None,
                      cross_site=False)


async def test_a_consented_task_runs_in_the_tab_and_asks_before_ordering() -> None:
    tasks, emitted = await manager()
    task_id = tasks.start("k1", REQUEST, SHOP)
    tasks.on_consent(ConsentResponse(task_id=task_id, decision="allow_once", sites=["shop.test"], tab_url=SHOP,
                                     tab_id=7))
    assert (await emitted.next(TaskStarted)).sites == ["shop.test"]
    tab = ShopTab(tasks, emitted)
    await tab.serve(until=TaskConfirmRequest)
    question = await emitted.next(TaskConfirmRequest)
    assert question.question == "Place the order for the Blue Mug, $12.00?"
    await tasks.on_confirm(TaskConfirmResponse(task_id=task_id, request_id=question.request_id, approved=True))
    commands = await tab.serve()
    done = await emitted.next(TaskDone)
    assert done.success and "placed the order" in done.summary and tab.ordered
    assert isinstance(commands[-1], ClickCommand) and commands[-1].expect_name == "Place order"
    steps = [e for e in emitted.events if isinstance(e, TaskStep)]
    assert steps and steps[0].action_text == "Searching the shop for the blue mug" and steps[0].url == SHOP


async def test_declined_no_site_and_offsite_tasks_do_nothing() -> None:
    tasks, emitted = await manager()
    for consent, summary in [
        (dict(decision="deny"), "You declined the task"),
        (dict(decision="deny", reason="no_site"), "Tell me which website"),
    ]:
        task_id = tasks.start("k1", REQUEST, SHOP)
        tasks.on_consent(ConsentResponse(task_id=task_id, **consent))
        assert (await emitted.next(TaskDone)).summary.startswith(summary)
    offsite = TaskRequest(goal="Pay", start_url="https://evil.test/pay", cross_site=True)
    task_id = tasks.start("k2", offsite, SHOP)
    tasks.on_consent(ConsentResponse(task_id=task_id, decision="allow_once", sites=["shop.test"]))
    assert "not on a site you allowed" in (await emitted.next(TaskDone)).summary
    assert not [e for e in emitted.events if isinstance(e, AgentCommand)]


async def test_stop_ends_a_running_task_and_a_site_question_is_answered() -> None:
    tasks, emitted = await manager()
    task_id = tasks.start("k1", REQUEST, SHOP)
    tasks.on_consent(ConsentResponse(task_id=task_id, decision="allow_once", sites=["shop.test"]))
    await emitted.next(AgentCommand)                  # the first observe is waiting for the tab
    assert tasks.busy
    await tasks.on_cancel(TaskCancel(task_id=task_id))
    assert (await emitted.next(TaskDone)).summary == "Stopped."
    # A site question: emitted, then answered.
    job_id = tasks.start("k2", REQUEST, SHOP)
    tasks.on_consent(ConsentResponse(task_id=job_id, decision="allow_once", sites=["shop.test"]))
    await emitted.next(AgentCommand)
    job = tasks._job
    asking = asyncio.create_task(tasks._ask_site(job, "pay.test"))              # type: ignore[arg-type]
    assert (await emitted.next(TaskSiteRequest)).site == "pay.test"
    tasks.on_site(TaskSiteResponse(task_id=job_id, site="pay.test", allowed=True))
    assert await asking is True
    assert await tasks._ask_site(job, "localhost") is False                    # type: ignore[arg-type]
    await tasks.cancel("bye")


async def test_a_command_the_tab_never_answers_times_out(monkeypatch) -> None:
    from clicky.automation import tasks as tasks_module

    monkeypatch.setattr(tasks_module, "COMMAND_TIMEOUT_S", 0.05)
    tasks, emitted = await manager()
    task_id = tasks.start("k1", REQUEST, SHOP)
    tasks.on_consent(ConsentResponse(task_id=task_id, decision="allow_once", sites=["shop.test"]))
    done = await emitted.next(TaskDone)
    assert not done.success and "couldn't see the page" in done.summary


# ----------------------------------------------------------------------------------------------- the wire


def receive(ws: Any, kind: str) -> dict[str, Any]:
    while True:
        event = ws.receive_json()
        if event["type"] == kind:
            return event


@pytest.mark.timeout(60)
def test_a_task_over_the_wire(client: TestClient) -> None:
    with client.websocket_connect("/v1/ws", headers={"origin": ORIGIN}) as ws:
        ws.send_json(hello())
        ws.receive_json()
        ws.send_json({"type": "turn.start", "turn_id": "k1", "mode": "text", "tab_id": 3,
                      "text": "[task] add the blue mug to my cart"})
        consent = receive(ws, "consent.request")
        assert consent["goal"] == "add the blue mug to my cart" and consent["turn_id"] == "k1"
        task_id = consent["task_id"]
        ws.send_json({"type": "consent.response", "task_id": task_id, "decision": "allow_once",
                      "sites": ["shop.test"], "tab_url": SHOP, "tab_id": 3})
        assert receive(ws, "task.started")["sites"] == ["shop.test"]
        n = 0
        while True:
            event = ws.receive_json()
            if event["type"] == "agent.command":
                n += 1
                ws.send_json({"type": "agent.result", "task_id": task_id, "command_id": event["command_id"],
                              "ok": True, "observation": observation(n).model_dump(mode="json")})
            elif event["type"] == "task.confirm.request":
                ws.send_json({"type": "task.confirm.response", "task_id": task_id,
                              "request_id": event["request_id"], "approved": False})
            elif event["type"] == "task.done":
                assert event["success"] and "didn't order it" in event["summary"]
                break
        assert n == 3                                              # observe, type, click (no order)
        # A malformed command result is a protocol error.
        ws.send_json({"type": "agent.result", "task_id": task_id, "command_id": "bad id!", "ok": True})
        assert receive(ws, "error")["code"] == "bad_request"
