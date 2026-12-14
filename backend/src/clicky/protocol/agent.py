"""The tab agent on the wire: the commands the backend's agent loop sends, and what the extension reports back.

The extension performs each command in the user's own tab with chrome.debugger (real clicks and keys), after checking
its own rules first (docs/SECURITY.md, "Tab agent"): only task tabs, only approved sites, never the companion's own UI,
never password fields. Every command comes back with a fresh observation of the page, so the agent always decides on
what is there now. Element refs ("e17") belong to one observation (`obs_id`): a ref from an older one is refused as
`stale_ref`, and a ref whose accessible name changed since (`expect_name`) as `target_changed`.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from clicky.protocol.page import ELEMENT_ID_PATTERN, PageContext, TabRef

OBS_ID_PATTERN = r"^[A-Za-z0-9_-]{1,40}$"
COMMAND_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
MAX_TEXT = 2000
MAX_NAME = 200
MAX_URL = 2048
MAX_WAIT_MS = 5000
MAX_SCROLL = 5000
MAX_TABS = 20
MAX_SUBMIT_LABELS = 8
MAX_THUMB_B64 = 400_000

Key = Literal[
    "Enter", "Escape", "Tab", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown",
    "Home", "End", "Control+A",
]
AgentError = Literal[
    "stale_ref",             # the ref is from an older observation
    "target_changed",        # the element's accessible name is not what the agent saw
    "not_found",             # no such element (or it is hidden / off the page)
    "covered",               # something else is on top of the element at its center
    "site_not_allowed",      # navigate / open_tab to a site the user didn't approve (`host` says which)
    "left_approved_sites",   # after an action, a task tab sits on an unapproved site (`host` says which)
    "not_task_tab",          # switch_tab / close_tab to a tab that isn't the task's
    "refused",               # a rule refused it (a password field, a file input, the companion's own UI)
    "dialog_open",           # a JavaScript dialog is waiting for the user
    "detached",              # the debugger is not attached any more (the user closed Chrome's bar)
    "timeout",
    "failed",
]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class _Target(_Model):
    ref: str = Field(pattern=ELEMENT_ID_PATTERN)
    obs_id: str = Field(pattern=OBS_ID_PATTERN)
    expect_name: str = Field(default="", max_length=MAX_NAME)   # the name the agent saw; checked before acting


class ObserveCommand(_Model):
    op: Literal["observe"] = "observe"


class ClickCommand(_Target):
    op: Literal["click"] = "click"
    allow_frame: bool = False          # the user approved clicking into an embedded frame (rule 6)


class TypeCommand(_Target):
    op: Literal["type"] = "type"
    text: str = Field(max_length=MAX_TEXT)
    clear: bool = True
    enter: bool = False


class KeyCommand(_Model):
    op: Literal["key"] = "key"
    key: Key


class ScrollCommand(_Model):
    op: Literal["scroll"] = "scroll"
    ref: str | None = Field(default=None, pattern=ELEMENT_ID_PATTERN)   # scroll that element into view, or the page
    obs_id: str | None = Field(default=None, pattern=OBS_ID_PATTERN)
    dy: int = Field(default=600, ge=-MAX_SCROLL, le=MAX_SCROLL)


class SelectCommand(_Target):
    op: Literal["select"] = "select"
    option: str = Field(max_length=MAX_NAME)


class HoverCommand(_Target):
    op: Literal["hover"] = "hover"


class NavigateCommand(_Model):
    op: Literal["navigate"] = "navigate"
    url: str = Field(max_length=MAX_URL)


class BackCommand(_Model):
    op: Literal["back"] = "back"


class OpenTabCommand(_Model):
    op: Literal["open_tab"] = "open_tab"
    url: str = Field(max_length=MAX_URL)


class SwitchTabCommand(_Model):
    op: Literal["switch_tab"] = "switch_tab"
    tab_id: int = Field(ge=0)


class CloseTabCommand(_Model):
    op: Literal["close_tab"] = "close_tab"
    tab_id: int = Field(ge=0)


class WaitCommand(_Model):
    op: Literal["wait"] = "wait"
    ms: int = Field(default=1000, ge=0, le=MAX_WAIT_MS)


AgentCommandBody = Annotated[
    ObserveCommand | ClickCommand | TypeCommand | KeyCommand | ScrollCommand | SelectCommand | HoverCommand
    | NavigateCommand | BackCommand | OpenTabCommand | SwitchTabCommand | CloseTabCommand | WaitCommand,
    Field(discriminator="op"),
]


class FocusInfo(_Model):
    """What a key press would act on: the focused element and, inside a form, the labels of its submit buttons."""

    ref: str | None = Field(default=None, pattern=ELEMENT_ID_PATTERN)
    kind: Literal["none", "field", "search", "message", "password"] = "none"
    form_submit_labels: list[str] = Field(default_factory=list)

    @field_validator("form_submit_labels")
    @classmethod
    def _few_labels(cls, labels: list[str]) -> list[str]:
        if len(labels) > MAX_SUBMIT_LABELS or any(len(label) > 80 for label in labels):
            raise ValueError(f"at most {MAX_SUBMIT_LABELS} labels of 80 characters")
        return labels


class DialogInfo(_Model):
    type: Literal["alert", "confirm", "prompt", "beforeunload"]
    message: str = Field(default="", max_length=500)


class Observation(_Model):
    obs_id: str = Field(pattern=OBS_ID_PATTERN)
    tab_id: int = Field(ge=0)
    page: PageContext
    focus: FocusInfo = Field(default_factory=FocusInfo)
    tabs: list[TabRef] = Field(default_factory=list)              # the task's tabs
    dialog: DialogInfo | None = None
    thumb_b64: str | None = Field(default=None, max_length=MAX_THUMB_B64)   # a small JPEG for the tracker

    @field_validator("tabs")
    @classmethod
    def _few_tabs(cls, tabs: list[TabRef]) -> list[TabRef]:
        if len(tabs) > MAX_TABS:
            raise ValueError(f"at most {MAX_TABS} tabs")
        return tabs
