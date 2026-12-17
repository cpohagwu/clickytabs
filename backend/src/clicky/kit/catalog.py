"""The models the companion can show at once: hand-built prefabs drawn by the extension's kit, and the ready-made
library models (kit/library.py) whose parts travel with the directive.

The brain names a prefab (`<show model="jet-engine"/>`), then its parts (`<part name="fan"/>`) and stages
(`<step name="power"/>`) as it talks. Ids, part names and steps here must match the extension's prefabs exactly
(extension/src/lib/kit/prefabs/; a unit test there compares them with kit.catalog.json, which `python -m
clicky.kit.export` writes from this module).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from functools import cache
from typing import get_args

from clicky.protocol.kit import Material, PartSpec, Shape


@dataclass(frozen=True)
class PartInfo:
    name: str
    label: str
    aliases: tuple[str, ...] = ()           # other words a model may use for it ("rotor" for the motor's coil)


@dataclass(frozen=True)
class PrefabInfo:
    id: str
    title: str
    blurb: str                                   # what it shows, for the prompt
    parts: tuple[PartInfo, ...]
    steps: tuple[str, ...] = ()
    aliases: tuple[str, ...] = field(default=())


def _parts(*pairs: tuple[str, str]) -> tuple[PartInfo, ...]:
    return tuple(PartInfo(name, label, PART_ALIASES.get(name, ())) for name, label in pairs)


# Synonyms models reach for (small ones especially, whose prompt lists model ids but not part names). Keyed by part
# name; a name used by several models (nucleus, shaft) shares its list.
PART_ALIASES: dict[str, tuple[str, ...]] = {
    "cylinder": ("cylinder block", "combustion chamber", "chamber"),
    "connecting-rod": ("rod", "conrod"),
    "crankshaft": ("crank",),
    "intake-valve": ("inlet valve", "intake"),
    "exhaust-valve": ("outlet valve",),
    "spark-plug": ("spark", "plug"),
    "fan": ("fan blades", "inlet", "air intake"),
    "compressor": ("compressor blades", "compressor stages"),
    "combustor": ("combustion chamber", "combustion", "burner", "chamber"),
    "turbine": ("turbine blades", "turbine stages"),
    "nozzle": ("exhaust", "exhaust nozzle", "outlet"),
    "shaft": ("axle", "spool", "driveshaft"),
    "magnets": ("magnet", "stator", "field magnets", "permanent magnets", "poles"),
    "coil": ("rotor", "armature", "wire loop", "loop", "windings", "winding"),
    "commutator": ("split ring", "split-ring commutator"),
    "brushes": ("brush", "carbon brushes", "contacts"),
    "battery": ("power source", "power supply", "cell"),
    "driver-gear": ("driving gear", "drive gear", "input gear", "first gear", "large gear"),
    "idler-gear": ("idler", "middle gear", "small gear"),
    "driven-gear": ("output gear", "follower", "last gear"),
    "teeth": ("tooth", "gear teeth", "cogs"),
    "shafts": ("axles", "axle", "shaft"),
    "asteroid-belt": ("asteroids", "belt"),
    "crust": ("lithosphere", "surface", "outer layer"),
    "mantle": ("upper mantle", "lower mantle", "asthenosphere"),
    "outer-core": ("liquid core", "liquid outer core"),
    "inner-core": ("solid core", "solid inner core", "core", "centre", "center"),
    "nucleus": ("cell nucleus", "atomic nucleus"),
    "protons": ("positive charges",),
    "neutrons": ("neutral particles",),
    "electrons": ("electron cloud", "negative charges"),
    "shells": ("orbits", "orbitals", "energy levels", "orbit", "electron shell"),
    "backbone": ("sugar phosphate backbone", "sugar-phosphate backbone", "strands", "strand", "sugar", "phosphate"),
    "base-pairs": ("bases", "base", "rungs", "nucleotides", "letters", "genetic code"),
    "adenine": ("a",),
    "thymine": ("t",),
    "guanine": ("g",),
    "cytosine": ("c",),
    "membrane": ("cell membrane", "plasma membrane", "cell wall"),
    "cytoplasm": ("cytosol",),
    "nucleolus": (),
    "mitochondria": ("mitochondrion", "powerhouse"),
    "endoplasmic-reticulum": ("er", "rough er", "smooth er", "reticulum"),
    "golgi": ("golgi body", "golgi complex", "golgi apparatus"),
    "ribosomes": ("ribosome",),
    "lysosomes": ("lysosome",),
    "dendrites": ("dendrite",),
    "cell-body": ("soma", "body", "cell"),
    "axon": (),
    "myelin": ("myelin sheath", "sheath", "insulation"),
    "axon-terminals": ("terminals", "axon terminal", "synapse", "synapses", "synaptic terminals"),
    "signal": ("impulse", "nerve impulse", "action potential", "electrical signal", "pulse"),
    "input-layer": ("inputs", "input", "input nodes"),
    "hidden-layers": ("hidden layer", "hidden", "hidden nodes"),
    "output-layer": ("outputs", "output", "output nodes", "prediction"),
    "weights": ("weight", "connections", "edges", "links"),
    "neuron": ("node", "nodes", "neurons", "unit", "units", "perceptron"),
}


PREFABS: dict[str, PrefabInfo] = {p.id: p for p in (
    PrefabInfo(
        "four-stroke-engine", "Four-stroke engine",
        "a cutaway cylinder: piston, connecting rod and crankshaft turning, valves opening in time",
        _parts(("cylinder", "Cylinder"), ("piston", "Piston"), ("connecting-rod", "Connecting rod"),
               ("crankshaft", "Crankshaft"), ("intake-valve", "Intake valve"), ("exhaust-valve", "Exhaust valve"),
               ("spark-plug", "Spark plug")),
        steps=("intake", "compression", "power", "exhaust"),
        aliases=("engine", "car engine", "piston engine", "combustion engine", "internal combustion engine",
                 "four stroke engine", "4-stroke engine", "otto engine"),
    ),
    PrefabInfo(
        "jet-engine", "Jet engine",
        "a cutaway turbofan with air flowing through it",
        _parts(("fan", "Fan"), ("compressor", "Compressor"), ("combustor", "Combustion chamber"),
               ("turbine", "Turbine"), ("nozzle", "Exhaust nozzle"), ("shaft", "Shaft")),
        aliases=("turbofan", "jet", "turbojet", "gas turbine", "airplane engine", "aircraft engine"),
    ),
    PrefabInfo(
        "electric-motor", "Electric motor",
        "a DC motor: a coil spinning between two magnets, fed through a commutator",
        _parts(("magnets", "Magnets"), ("coil", "Coil"), ("commutator", "Commutator"), ("brushes", "Brushes"),
               ("shaft", "Shaft"), ("battery", "Battery")),
        aliases=("motor", "dc motor", "electromagnetic motor"),
    ),
    PrefabInfo(
        "gear-train", "Gear train",
        "three meshing gears of different sizes turning at different speeds",
        _parts(("driver-gear", "Driver gear"), ("idler-gear", "Idler gear"), ("driven-gear", "Driven gear"),
               ("teeth", "Teeth"), ("shafts", "Shafts")),
        aliases=("gears", "gearbox", "gear ratio", "gear system", "meshing gears"),
    ),
    PrefabInfo(
        "solar-system", "Solar system",
        "the Sun with the eight planets on their orbits, inner planets faster",
        _parts(("sun", "Sun"), ("mercury", "Mercury"), ("venus", "Venus"), ("earth", "Earth"), ("mars", "Mars"),
               ("asteroid-belt", "Asteroid belt"), ("jupiter", "Jupiter"), ("saturn", "Saturn"),
               ("uranus", "Uranus"), ("neptune", "Neptune")),
        aliases=("planets", "the solar system", "our solar system", "planetary system"),
    ),
    PrefabInfo(
        "earth-layers", "Earth's layers",
        "a cutaway Earth showing its layers",
        _parts(("crust", "Crust"), ("mantle", "Mantle"), ("outer-core", "Outer core"), ("inner-core", "Inner core")),
        aliases=("earth", "layers of the earth", "earth structure", "earth interior", "inside the earth"),
    ),
    PrefabInfo(
        "atom", "Atom",
        "a Bohr-style atom: protons and neutrons in the nucleus, electrons on shells",
        _parts(("nucleus", "Nucleus"), ("protons", "Protons"), ("neutrons", "Neutrons"), ("electrons", "Electrons"),
               ("shells", "Electron shells")),
        aliases=("bohr model", "atomic structure", "atom model", "structure of an atom"),
    ),
    PrefabInfo(
        "dna", "DNA double helix",
        "a turning double helix: two backbones joined by base pairs",
        _parts(("backbone", "Sugar-phosphate backbone"), ("base-pairs", "Base pairs"), ("adenine", "Adenine"),
               ("thymine", "Thymine"), ("guanine", "Guanine"), ("cytosine", "Cytosine")),
        aliases=("double helix", "dna structure", "dna molecule", "deoxyribonucleic acid"),
    ),
    PrefabInfo(
        "animal-cell", "Animal cell",
        "a cutaway animal cell with its organelles",
        _parts(("membrane", "Cell membrane"), ("cytoplasm", "Cytoplasm"), ("nucleus", "Nucleus"),
               ("nucleolus", "Nucleolus"), ("mitochondria", "Mitochondria"),
               ("endoplasmic-reticulum", "Endoplasmic reticulum"), ("golgi", "Golgi apparatus"),
               ("ribosomes", "Ribosomes"), ("lysosomes", "Lysosomes")),
        aliases=("cell", "eukaryotic cell", "human cell", "cell structure"),
    ),
    PrefabInfo(
        "neuron", "Neuron",
        "a nerve cell with a signal travelling down its axon",
        _parts(("dendrites", "Dendrites"), ("cell-body", "Cell body"), ("nucleus", "Nucleus"), ("axon", "Axon"),
               ("myelin", "Myelin sheath"), ("axon-terminals", "Axon terminals"), ("signal", "Nerve signal")),
        aliases=("nerve cell", "brain cell", "neurone", "nerve impulse"),
    ),
    PrefabInfo(
        "neural-network", "Neural network",
        "layers of connected nodes with signals flowing from input to output",
        _parts(("input-layer", "Input layer"), ("hidden-layers", "Hidden layers"), ("output-layer", "Output layer"),
               ("weights", "Weights"), ("neuron", "Neuron")),
        aliases=("artificial neural network", "neural net", "deep learning", "perceptron",
                 "multilayer perceptron", "deep neural network"),
    ),
)}

SHAPES: tuple[str, ...] = get_args(Shape)
MATERIALS: tuple[str, ...] = get_args(Material)

_NON_WORD = re.compile(r"[^a-z0-9]+")


def _key(text: str) -> str:
    """Case, spaces, hyphens and punctuation don't matter: "Four-Stroke Engine" == "four stroke engine"."""
    return _NON_WORD.sub("", text.lower())


_BY_KEY: dict[str, str] = {}
for _prefab in PREFABS.values():
    for _name in (_prefab.id, _prefab.title, *_prefab.aliases):
        _BY_KEY.setdefault(_key(_name), _prefab.id)


def find_prefab(name: str | None) -> PrefabInfo | None:
    """A prefab by id, title or alias, ignoring case and punctuation."""
    prefab_id = _BY_KEY.get(_key(name or ""))
    return PREFABS[prefab_id] if prefab_id else None


_ARTICLES = frozenset({"a", "an", "the"})
_WORDS = re.compile(r"[a-z0-9]+")
MIN_TAIL_KEY = 6               # "simple pendulum" -> pendulum, but "fuel cell" never -> a model called "cell"


def model_key(text: str) -> str:
    """Like _key, without a leading article ("the human heart" == "human heart")."""
    words = _WORDS.findall(text.lower())
    while words and words[0] in _ARTICLES:
        words = words[1:]
    return "".join(words)


@cache
def _library_infos() -> dict[str, PrefabInfo]:
    from clicky.kit.library import library

    return {
        model.id: PrefabInfo(
            model.id, model.title, "",
            tuple(PartInfo(part.name, part.label, tuple(part.aliases)) for part in model.parts if part.label),
            aliases=tuple(model.aliases))
        for model in library().values() if model.id not in PREFABS
    }


@cache
def _model_index() -> dict[str, str]:
    index = {key: prefab_id for key, prefab_id in _BY_KEY.items()}
    for info in _library_infos().values():
        for name in (info.id, info.title, *info.aliases):
            index.setdefault(model_key(name), info.id)
    return index


def model_info(model_id: str | None) -> PrefabInfo | None:
    """A prefab or a library model by id."""
    if not model_id:
        return None
    return PREFABS.get(model_id) or _library_infos().get(model_id)


def find_model(name: str | None) -> PrefabInfo | None:
    """A prefab or library model by id, title or alias: exactly (ignoring case, punctuation, a leading article and a
    plural), else by the longest known name the words end with ("old tungsten light bulb" -> the light bulb)."""
    index = _model_index()
    words = _WORDS.findall((name or "").lower())
    while words and words[0] in _ARTICLES:
        words = words[1:]
    for start in range(len(words)):
        key = "".join(words[start:])
        if start and len(key) < MIN_TAIL_KEY:
            break
        for variant in (key, key[:-2] if key.endswith("es") else "", key[:-1] if key.endswith("s") else ""):
            if variant and variant in index:
                return model_info(index[variant])
    return None


def library_parts(model_id: str) -> list[PartSpec] | None:
    """A library model's parts, to send with its directive (None for a prefab, which the extension draws itself)."""
    if model_id in PREFABS:
        return None
    from clicky.kit.library import library

    model = library().get(model_id)
    return model.specs() if model is not None else None


def find_part(prefab: PrefabInfo, name: str | None) -> PartInfo | None:
    """A part of `prefab` by name or label, ignoring case and punctuation ("outer core" -> outer-core)."""
    key = _key(name or "")
    if not key:
        return None
    variants = [{key}, {key + "s", key + "es", key[:-1] if key.endswith("s") else key,
                        key[:-2] if key.endswith("es") else key}]        # "electron" -> "electrons"
    for wanted in variants:                                              # an exact name or label wins
        for part in prefab.parts:
            if wanted & {_key(part.name), _key(part.label)}:
                return part
    for wanted in variants:                                              # then a synonym
        for part in prefab.parts:
            if wanted & {_key(alias) for alias in part.aliases}:
                return part
    return None


# Words too vague to light a part up when they are merely spoken ("the cell", "its body", "the core").
_SPOT_SKIP = frozenset({
    "a", "t", "g", "c", "er", "body", "cell", "base", "bases", "loop", "letters", "input", "output", "inputs",
    "outputs",
    "node", "nodes", "unit", "units", "surface", "center", "centre", "core", "contacts", "hidden", "genetic code",
    "outer layer", "poles", "plug", "chamber",
})


@cache
def spot_terms(prefab_id: str) -> tuple[re.Pattern[str], dict[str, str], frozenset[str]] | None:
    """What lights a part up when the speech says it: its label, its name and its synonyms (plurals too), longest
    first. Returns the pattern, term -> part name, and the leading words of multi-word terms ("split" of "split
    ring"), so speech that ends in them can wait for the rest."""
    prefab = model_info(prefab_id)
    if prefab is None:
        return None
    terms: dict[str, str] = {}
    for part in prefab.parts:
        for word in (part.label, part.name.replace("-", " "), *part.aliases):
            term = " ".join(word.lower().replace("-", " ").split())
            if len(term) >= 3 and term not in _SPOT_SKIP:
                terms.setdefault(term, part.name)
    alternatives = [re.escape(t).replace(r"\ ", r"[\s-]+") for t in sorted(terms, key=len, reverse=True)]
    pattern = re.compile(r"(?<![A-Za-z0-9])(" + "|".join(alternatives) + r")(?:e?s)?(?![A-Za-z0-9])", re.IGNORECASE)
    words = [term.split() for term in terms]
    prefixes = frozenset(" ".join(w[:k]) for w in words for k in range(1, len(w)))
    return pattern, terms, prefixes


def spoken_term(text: str) -> str:
    return " ".join(text.lower().replace("-", " ").split())


def find_step(prefab: PrefabInfo, name: str | None) -> str | None:
    key = _key(name or "")
    return next((step for step in prefab.steps if _key(step) == key), None)


def catalog_json() -> dict[str, object]:
    """What the extension needs: every prefab's parts and steps, and the shapes and materials builds may use."""
    return {
        "prefabs": [
            {"id": p.id, "title": p.title, "parts": [{"name": part.name, "label": part.label} for part in p.parts],
             "steps": list(p.steps)}
            for p in PREFABS.values()
        ],
        "shapes": list(SHAPES),
        "materials": list(MATERIALS),
    }
