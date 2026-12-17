"""Ready-made models: a curated library of everyday things, each a list of kit parts (like a build) kept as data.

A library model shows at once, like a prefab: the brain names it (`<show model="light bulb"/>`, or a `<build>` whose
title matches), the backend sends its parts with the model directive, and the extension's kit assembles them. Its
labelled parts light up as the speech names them. One JSON file per model lives in `library/` next to this module;
`python -m clicky.kit.library [--check] [id ...]` validates them (render them with
`node scripts/render-library.mjs` in extension/).

A file: {"id", "title", "aliases": [...], "parts": [PartSpec + optional "aliases"]}. Parts with a label are the
model's named parts (they can be lit up and labelled); unlabelled parts are structure. A part may be parented only to
an earlier part: it then moves with it, and lights up with it.
"""

from __future__ import annotations

import json
import re
import sys
from functools import cache
from importlib import resources

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from clicky.protocol.kit import MAX_PARTS, PartSpec

MODEL_ID_PATTERN = r"^[a-z0-9][a-z0-9-]{0,39}$"
MIN_PARTS = 4
MIN_LABELLED = 3
# An alias is a name people call the thing, not a request ("how a toaster works", "eye diagram").
_PHRASE = re.compile(r"^(how|what|why)\b|\bworks?$|\bdiagram$|^parts of\b", re.IGNORECASE)


class LibraryPart(PartSpec):
    aliases: list[str] = Field(default_factory=list)      # other words for it, so it lights up when they are said

    def spec(self) -> PartSpec:
        return PartSpec.model_validate(self.model_dump(exclude={"aliases"}, exclude_none=True))


class LibraryModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(pattern=MODEL_ID_PATTERN)
    title: str = Field(min_length=1, max_length=80)
    aliases: list[str] = Field(default_factory=list)
    parts: list[LibraryPart]

    @field_validator("parts")
    @classmethod
    def _count(cls, value: list[LibraryPart]) -> list[LibraryPart]:
        if not MIN_PARTS <= len(value) <= MAX_PARTS:
            raise ValueError(f"{MIN_PARTS} to {MAX_PARTS} parts")
        return value

    @model_validator(mode="after")
    def _structure(self) -> LibraryModel:
        seen: set[str] = set()
        for part in self.parts:
            if part.name in seen:
                raise ValueError(f"duplicate part name {part.name!r}")
            if part.parent is not None and part.parent not in seen:
                raise ValueError(f"{part.name}: parent {part.parent!r} must be an earlier part")
            seen.add(part.name)
        if sum(1 for part in self.parts if part.label) < MIN_LABELLED:
            raise ValueError(f"at least {MIN_LABELLED} labelled parts")
        for alias in self.aliases:
            if _PHRASE.search(alias):
                raise ValueError(f"alias {alias!r} is a phrase, not a name people call the thing")
        return self

    def specs(self) -> list[PartSpec]:
        return [part.spec() for part in self.parts]


def _files() -> list[tuple[str, str]]:
    folder = resources.files("clicky.kit") / "library"
    if not folder.is_dir():
        return []
    return sorted((entry.name, entry.read_text(encoding="utf-8")) for entry in folder.iterdir()
                  if entry.name.endswith(".json"))


def _load(file: str, text: str) -> LibraryModel:
    model = LibraryModel.model_validate_json(text)
    if f"{model.id}.json" != file:
        raise ValueError(f"{file}: id {model.id!r} must match the file name")
    return model


@cache
def library() -> dict[str, LibraryModel]:
    """Every library model by id (read once). A bad file is skipped here; tests and `--check` report it."""
    models: dict[str, LibraryModel] = {}
    for file, text in _files():
        try:
            model = _load(file, text)
        except (ValidationError, ValueError):
            continue
        models[model.id] = model
    return models


def check(ids: list[str] | None = None) -> list[str]:
    """Problems in the library files (all, or the given ids): validation errors and name clashes."""
    from clicky.kit.catalog import PREFABS, model_key

    problems: list[str] = []
    owners: dict[str, str] = {}
    for prefab in PREFABS.values():
        for name in (prefab.id, prefab.title, *prefab.aliases):
            owners.setdefault(model_key(name), prefab.id)
    for file, text in _files():
        model_id = file.removesuffix(".json")
        try:
            model = _load(file, text)
        except ValidationError as error:
            if not ids or model_id in ids:
                for item in error.errors():
                    where = ".".join(str(p) for p in item["loc"])
                    problems.append(f"{file}: {where}: {item['msg']}")
            continue
        except ValueError as error:
            if not ids or model_id in ids:
                problems.append(str(error))
            continue
        for name in dict.fromkeys((model.id, model.title, *model.aliases)):
            key = model_key(name)
            owner = owners.setdefault(key, model.id)
            if owner != model.id and (not ids or model.id in ids or owner in ids):
                problems.append(f"{file}: name {name!r} is taken by {owner}")
    return problems


def main(argv: list[str]) -> int:
    ids = [a for a in argv if not a.startswith("--")]
    problems = check(ids or None)
    for problem in problems:
        print(problem)
    models = library()
    shown = [models[i] for i in ids if i in models] if ids else list(models.values())
    if "--check" not in argv:
        for model in shown:
            labelled = sum(1 for p in model.parts if p.label)
            print(f"ok {model.id}: {len(model.parts)} parts, {labelled} labelled")
    print(json.dumps({"models": len(models), "problems": len(problems)}))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
