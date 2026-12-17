"""Browser tasks: the brain proposes, the user consents, the tab agent acts in the user's own tab.

    brain reply  <task start_url="...">goal</task>         (validated: http(s) URL, goal length)
    TaskManager.start()  consent.request -> the extension's consent window (sites worked out from the real tab URL)
    consent.response     deny -> task.done(false); allow -> the sites the user approved and the task tab
    task.started         the extension attaches to the tab (chrome.debugger) and shows the tracker
    TabAgent             agent.command -> agent.result (with a fresh observation), one action per step; the gate's
                         questions go out as task.confirm.request, a site the task needs as task.site.request
    task.step            what each step did (+ a thumbnail); task.cancel stops it; task.done reports the outcome

One task per session at a time; a new one is refused while another runs. The extension enforces the approved sites
on every command whatever the model asks, and the start URL must be on one of them.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from clicky.automation.tab_agent import AgentLimits, AgentStopped, TabAgent
from clicky.brain.directives import TaskRequest
from clicky.capabilities.fallback import NoUsableProvider
from clicky.capabilities.kinds import Capability
from clicky.capabilities.registry import Capabilities
from clicky.config import Settings
from clicky.protocol.agent import AgentCommandBody, Observation
from clicky.protocol.events import (
    AgentCommand,
    AgentResult,
    ConsentRequest,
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

log = logging.getLogger(__name__)

CONSENT_TIMEOUT_S = 180.0
COMMAND_TIMEOUT_S = 90.0              # an action (25 s at most) plus a page dialog the user must close (60 s)
ANSWER_TIMEOUT_S = 120.0              # the user's answer in the tracker (the extension unblocks input after 125 s)
TASK_TIMEOUT_S = 15 * 60.0
_SITE = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)+$")


class TaskFailure(Exception):
    """Ends the task with this message for the user."""


@dataclass
class _Job:
    task_id: str
    turn_id: str
    request: TaskRequest
    page_url: str | None
    consent: asyncio.Future[ConsentResponse]
    commands: dict[str, asyncio.Future[AgentResult]] = field(default_factory=dict)
    confirm: tuple[str, asyncio.Future[TaskConfirmResponse]] | None = None
    site: tuple[str, asyncio.Future[bool]] | None = None
    cancelled: bool = False


def in_site(host: str | None, site: str) -> bool:
    host = (host or "").lower().rstrip(".")
    return host == site or host.endswith("." + site)


class TaskManager:
    def __init__(self, capabilities: Capabilities, settings: Settings, emit: Callable[[Event], None],
                 limits: AgentLimits | None = None) -> None:
        self._capabilities = capabilities
        self._settings = settings
        self._emit = emit
        self._limits = limits or AgentLimits(max_steps=settings.automation_max_steps)
        self._job: _Job | None = None
        self._task: asyncio.Task[None] | None = None
        self.finished: list[tuple[str, bool, str]] = []        # (task_id, success, summary): tests, logs

    @property
    def busy(self) -> bool:
        job, task = self._job, self._task
        return (task is not None and not task.done() and job is not None
                and not any(entry[0] == job.task_id for entry in self.finished))

    def start(self, turn_id: str, request: TaskRequest, page_url: str | None) -> str:
        task_id = uuid.uuid4().hex
        if self.busy:
            self._emit(TaskDone(task_id=task_id, success=False,
                                summary="Another browser task is still running. Stop it first."))
            return task_id
        job = _Job(task_id=task_id, turn_id=turn_id, request=request, page_url=page_url,
                   consent=asyncio.get_running_loop().create_future())
        self._job = job
        # Sent now, before this turn's turn.done: the extension maps the turn to its tab only while the turn is open.
        self._emit(ConsentRequest(turn_id=turn_id, task_id=task_id, goal=request.goal, start_url=request.start_url))
        self._task = asyncio.create_task(self._run(job), name=f"task-{task_id}")
        return task_id

    # ------------------------------------------------------------------------------------------- client events

    def _current(self, task_id: str) -> _Job | None:
        job = self._job
        return job if job is not None and job.task_id == task_id else None

    def on_consent(self, event: ConsentResponse) -> None:
        job = self._current(event.task_id)
        if job is not None and not job.consent.done():
            job.consent.set_result(event)

    def on_result(self, event: AgentResult) -> None:
        job = self._current(event.task_id)
        waiter = job.commands.pop(event.command_id, None) if job is not None else None
        if waiter is not None and not waiter.done():
            waiter.set_result(event)

    async def on_confirm(self, event: TaskConfirmResponse) -> None:
        job = self._current(event.task_id)
        if job is not None and job.confirm is not None and job.confirm[0] == event.request_id:
            waiter = job.confirm[1]
            job.confirm = None
            if not waiter.done():
                waiter.set_result(event)

    def on_site(self, event: TaskSiteResponse) -> None:
        job = self._current(event.task_id)
        if job is not None and job.site is not None and job.site[0] == event.site:
            waiter = job.site[1]
            job.site = None
            if not waiter.done():
                waiter.set_result(event.allowed)

    async def on_cancel(self, event: TaskCancel) -> None:
        job = self._current(event.task_id)
        if job is None or self._task is None or self._task.done():
            return
        job.cancelled = True
        self._task.cancel()

    async def cancel(self, reason: str | None = None) -> None:
        """Stop everything now (session closed, new conversation)."""
        job, task = self._job, self._task
        if task is None or task.done():
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task
        if reason is not None and job is not None:
            self._done(job, False, reason)

    # ------------------------------------------------------------------------------------------------ job

    def _done(self, job: _Job, success: bool, summary: str, final_url: str | None = None) -> None:
        if any(entry[0] == job.task_id for entry in self.finished):
            return
        self.finished.append((job.task_id, success, summary))
        # The summary describes the user's account on the site (orders, names): DEBUG only.
        log.info("task %s %s (%d-character summary)", job.task_id, "done" if success else "failed", len(summary))
        log.debug("task %s summary: %s", job.task_id, summary[:200])
        self._emit(TaskDone(task_id=job.task_id, success=success, summary=summary[:2000], final_url=final_url))

    async def _run(self, job: _Job) -> None:
        try:
            await asyncio.wait_for(self._consent_and_run(job), TASK_TIMEOUT_S)
        except asyncio.CancelledError:
            if job.cancelled:
                self._done(job, False, "Stopped.")
            raise
        except TaskFailure as exc:
            self._done(job, False, str(exc))
        except AgentStopped as exc:
            self._done(job, False, str(exc))
        except NoUsableProvider as exc:
            self._done(job, False, f"No agent model is available ({exc.failures[0][1] if exc.failures else exc}).")
        except TimeoutError:
            self._done(job, False, "The task took too long and was stopped.")
        except Exception as exc:
            log.exception("task %s crashed", job.task_id)
            self._done(job, False, f"The task failed: {exc}")
        finally:
            for waiter in job.commands.values():
                waiter.cancel()

    async def _consent_and_run(self, job: _Job) -> None:
        try:
            consent = await asyncio.wait_for(job.consent, CONSENT_TIMEOUT_S)
        except TimeoutError as exc:
            raise TaskFailure("No answer to the consent request, so nothing was done.") from exc
        if consent.decision == "deny":
            if consent.reason == "no_site":
                raise TaskFailure("Tell me which website to do that on, and I'll open it and do it there.")
            raise TaskFailure("You declined the task, so nothing was done.")
        sites = sorted(set(consent.sites))
        start_url = job.request.start_url
        if start_url is not None and not any(in_site(urlsplit(start_url).hostname, site) for site in sites):
            raise TaskFailure("The task's address is not on a site you allowed, so nothing was done.")
        self._emit(TaskStarted(task_id=job.task_id, goal=job.request.goal, sites=sites))
        last_url: list[str | None] = [None]

        def on_step(n: int, text: str, observation: Observation | None) -> None:
            url = observation.page.url if observation is not None else None
            last_url[0] = url or last_url[0]
            self._emit(TaskStep(task_id=job.task_id, n=n, action_text=text[:300], url=url,
                                thumb_b64=observation.thumb_b64 if observation is not None else None))

        agent = TabAgent(
            self._capabilities.get(Capability.AGENT_LLM), goal=job.request.goal, start_url=start_url,
            send=lambda command: self._command(job, command), ask_user=lambda q: self._ask_user(job, q),
            ask_site=lambda host: self._ask_site(job, host), on_step=on_step, limits=self._limits)
        log.info("task %s started on %s", job.task_id, ", ".join(sites))
        success, summary = await agent.run()
        self._done(job, success, summary, last_url[0])

    # ------------------------------------------------------------------------------------- talking to the tab

    async def _command(self, job: _Job, command: AgentCommandBody) -> AgentResult:
        command_id = uuid.uuid4().hex[:16]
        waiter: asyncio.Future[AgentResult] = asyncio.get_running_loop().create_future()
        job.commands[command_id] = waiter
        self._emit(AgentCommand(task_id=job.task_id, command_id=command_id, command=command))
        try:
            return await asyncio.wait_for(waiter, COMMAND_TIMEOUT_S)
        except TimeoutError:
            job.commands.pop(command_id, None)
            return AgentResult(task_id=job.task_id, command_id=command_id, ok=False, error="timeout",
                               detail="the tab did not answer")

    async def _ask_user(self, job: _Job, question: str) -> tuple[bool, str | None]:
        request_id = uuid.uuid4().hex[:16]
        waiter: asyncio.Future[TaskConfirmResponse] = asyncio.get_running_loop().create_future()
        job.confirm = (request_id, waiter)
        self._emit(TaskConfirmRequest(task_id=job.task_id, request_id=request_id, question=question[:300]))
        try:
            answer = await asyncio.wait_for(waiter, ANSWER_TIMEOUT_S)
        except TimeoutError:
            job.confirm = None
            return False, "no answer"
        return answer.approved, answer.note

    async def _ask_site(self, job: _Job, host: str) -> bool:
        site = host.lower().rstrip(".")
        if not _SITE.match(site):
            return False
        waiter: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        job.site = (site, waiter)
        self._emit(TaskSiteRequest(task_id=job.task_id, site=site))
        try:
            return await asyncio.wait_for(waiter, ANSWER_TIMEOUT_S)
        except TimeoutError:
            job.site = None
            return False
