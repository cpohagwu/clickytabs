"""The irreversible-step gate: enforced in code, whatever the agent model does.

The agent is told to ask the user before irreversible steps, and Claude does, but a small local model once clicked
"Place order" without asking. So every click is checked first: if the element's accessible name reads like an
irreversible action (place order, pay, buy, send, delete, book, ...), the user is asked in the tracker before the
click happens, unless they just approved the agent's own question (one approval covers one such step).

Enter submits too. A `key` Enter (or `type` with Enter) is judged by the field it lands in: inside a form, it asks
when one of the form's submit buttons reads as irreversible ("Press Enter to submit “Place order” on shop.example?");
outside a form, it asks when the field is a message / reply / comment box (Enter sends there). The extension sends
the element names and the focus with every observation, and refuses a click whose target's name changed since
(`target_changed`), so the label judged here is the one clicked.
"""

from __future__ import annotations

import re

from clicky.protocol.agent import FocusInfo

IRREVERSIBLE = re.compile(
    r"\b("
    r"place (?:my |your |the )?order|order now|complete (?:order|purchase|booking|payment|checkout)"
    r"|confirm (?:and pay|order|purchase|payment|booking|transfer)|submit (?:order|payment)"
    r"|buy(?: now| it now)?|purchase|pay(?: now)?|proceed to payment|check ?out now"
    r"|send(?: now| message| email| money)?|post|publish|tweet|reply"
    r"|delete|close account|remove account|cancel (?:my |your )?(?:order|subscription|account|booking)"
    r"|unsubscribe|transfer|donate|book(?: now)?|reserve|subscribe|sign up|accept (?:terms|and continue)"
    r")\b",
    re.IGNORECASE,
)
MAX_LABEL = 80


def irreversible(label: str) -> bool:
    return bool(IRREVERSIBLE.search(" ".join(label.split())))


def click_question(label: str, host: str) -> str | None:
    """The question to ask before clicking an element with this name, or None when it may go ahead."""
    label = " ".join(label.split())[:MAX_LABEL]
    return f"Click “{label}” on {host}?" if label and irreversible(label) else None


def enter_question(focus: FocusInfo | None, host: str) -> str | None:
    """The question to ask before pressing Enter in the focused field, or None when Enter commits to nothing."""
    if focus is None:
        return f"Press Enter on {host}? (I couldn't tell what it would submit.)"
    risky = next((label for label in focus.form_submit_labels if irreversible(label)), None)
    if risky:
        return f"Press Enter to submit “{' '.join(risky.split())[:MAX_LABEL]}” on {host}?"
    if not focus.form_submit_labels and focus.kind == "message":
        return f"Press Enter to send what I typed on {host}?"
    return None


def frame_question(host: str) -> str:
    return f"Click inside an embedded frame on {host}? I can't see what it holds."
