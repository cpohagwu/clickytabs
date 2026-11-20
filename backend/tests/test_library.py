"""The ready-made model library (kit/library/): every file is valid and findable, names don't clash, and a library
model is shown at once with its parts, wherever the brain names it."""

from __future__ import annotations

from importlib import resources
from typing import Any

import pytest
from pydantic import ValidationError

from clicky.brain.context import render_page
from clicky.brain.directives import BuildRequest, DirectiveAt, ReplyParser, SpeechText
from clicky.kit.catalog import PREFABS, find_model, library_parts, model_info, spot_terms
from clicky.kit.library import LibraryModel, check, library
from clicky.protocol.events import ModelDirective, PartDirective
from clicky.protocol.kit import MAX_PARTS, PartSpec
from clicky.protocol.page import OpenModel, PageContext, Viewport

PAGE = PageContext(url="https://example.com/", title="Example", viewport=Viewport(width=1280, height=720))


def run(text: str, step: int = 1000, page: PageContext | None = None) -> tuple[str, list[Any]]:
    parser = ReplyParser(page, None, id_prefix="abcdef123")
    out: list[Any] = []
    for i in range(0, len(text), step):
        out += parser.feed(text[i:i + step])
    out += parser.close()
    return "".join(e.text for e in out if isinstance(e, SpeechText)), [e for e in out if not isinstance(e, SpeechText)]


def timed(events: list[Any]) -> list[Any]:
    return [e.directive for e in events if isinstance(e, DirectiveAt)]


# ------------------------------------------------------------------------------------------------------ files


def test_every_library_file_is_valid_and_no_name_clashes() -> None:
    assert check() == []
    files = [f for f in (resources.files("clicky.kit") / "library").iterdir() if f.name.endswith(".json")]
    assert len(library()) == len(files) >= 3
    for model in library().values():
        assert model.id not in PREFABS
        labelled = [p for p in model.parts if p.label]
        assert len(labelled) >= 3, model.id
        info = model_info(model.id)
        assert info is not None and [p.name for p in info.parts] == [p.name for p in labelled]
        assert find_model(model.title) is not None
        assert spot_terms(model.id) is not None


def test_a_library_file_is_checked_for_structure() -> None:
    part = {"name": "a", "shape": "box", "size": [1, 1, 1], "label": "A"}
    good = {"id": "x", "title": "X", "parts": [part, {**part, "name": "b", "label": "B"},
                                                {**part, "name": "c", "label": "C"}, {**part, "name": "d"}]}
    assert LibraryModel.model_validate(good).specs()[0] == PartSpec(name="a", shape="box", size=[1, 1, 1], label="A")
    for broken in (
        {**good, "parts": good["parts"][:3]},                                          # too few parts
        {**good, "parts": good["parts"] * 11},                                        # too many, and duplicates
        {**good, "parts": [*good["parts"][:3], {**part, "name": "d", "parent": "zz"}]},    # unknown parent
        {**good, "parts": [{**p, "label": None} for p in good["parts"]]},                 # nothing labelled
        {**good, "id": "Bad Id"},
        {**good, "extra": 1},
    ):
        with pytest.raises(ValidationError):
            LibraryModel.model_validate(broken)


# ------------------------------------------------------------------------------------------------------ lookup


def test_lookup_takes_names_people_use() -> None:
    assert find_model("light bulb").id == "tungsten-light-bulb"                   # type: ignore[union-attr]
    assert find_model("The Human Heart").id == "heart"                           # type: ignore[union-attr]
    assert find_model("bikes").id == "bicycle"                                   # type: ignore[union-attr]
    assert find_model("an old tungsten light bulb").id == "tungsten-light-bulb"  # type: ignore[union-attr]
    assert find_model("jet engine").id == "jet-engine"                           # type: ignore[union-attr]
    assert find_model("prison cell") is None              # a short last word never stands for a whole name
    assert find_model("zorblax gizmo") is None
    assert find_model("") is None
    assert library_parts("jet-engine") is None             # prefabs are drawn by the extension's own code
    assert len(library_parts("bicycle") or []) == len(library()["bicycle"].parts)


# ------------------------------------------------------------------------------------------------- directives


@pytest.mark.parametrize("step", [1, 1000])
def test_a_library_model_is_shown_at_once_with_its_parts(step: int) -> None:
    speech, events = run('Here is one. <show model="light bulb"/> Current heats the filament.', step)
    assert speech == "Here is one. Current heats the filament."
    assert not [e for e in events if isinstance(e, BuildRequest)]
    shown, lit = timed(events)
    assert isinstance(shown, ModelDirective)
    assert (shown.prefab, shown.title) == ("tungsten-light-bulb", "Tungsten light bulb")
    assert shown.parts == library()["tungsten-light-bulb"].specs()
    assert lit == PartDirective(model_id=shown.model_id, name="filament", label="Tungsten filament")


def test_a_build_or_3d_scene_of_a_library_thing_shows_it_where_the_tag_sat() -> None:
    text = ('Let me build one. <build title="Bicycle">A road bike with two wheels</build> The chain turns the '
            'wheel. <scene kind="three" title="Human heart">A heart</scene> It beats.')
    speech, events = run(text)
    assert speech == "Let me build one. The chain turns the wheel. It beats."
    assert not [e for e in events if isinstance(e, BuildRequest)]
    found = [e for e in events if isinstance(e, DirectiveAt)]
    models = [e for e in found if isinstance(e.directive, ModelDirective)]
    assert [e.directive.prefab for e in models] == ["bicycle", "heart"]
    first = "Let me build one. "
    assert [e.at_char for e in models] == [len(first), len(first + "The chain turns the wheel. ")]
    assert [e.directive.name for e in found if isinstance(e.directive, PartDirective)] == ["chain", "rear-wheel"]


def test_parts_of_a_library_model_light_up_by_tag_name_or_synonym() -> None:
    _s, events = run('<show model="heart"/> Blood leaves through the aorta. <part name="mitral valve"/>This valve '
                     'shuts, and the right atria fill.')
    names = [d.name for d in timed(events) if isinstance(d, PartDirective)]
    assert names == ["aorta", "mitral-valve", "right-atrium"]


def test_a_library_model_on_the_page_keeps_its_parts_for_the_next_turn() -> None:
    page = PAGE.model_copy(update={"model": OpenModel(model_id="z-m1", prefab="heart", title="Human heart")})
    _s, events = run('<part name="septum"/>This wall splits the heart.', page=page)
    assert timed(events) == [PartDirective(model_id="z-m1", name="septum", label="Septum")]
    assert '"Human heart"; its parts: left-ventricle, right-ventricle,' in render_page(page)


def test_a_model_directive_carries_at_most_the_part_limit() -> None:
    part = PartSpec(name="a", shape="box")
    ModelDirective(model_id="a-m1", prefab="x", parts=[part] * MAX_PARTS)
    with pytest.raises(ValidationError):
        ModelDirective(model_id="a-m1", prefab="x", parts=[part] * (MAX_PARTS + 1))
