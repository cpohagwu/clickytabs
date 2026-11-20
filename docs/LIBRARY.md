# The model library

ClickyTabs shows a 3D model whenever someone asks how a physical thing works. Common things are ready-made: 245
models of everyday things are kept as data in
[`backend/src/clicky/kit/library/`](../backend/src/clicky/kit/library/). Examples include a light bulb, a bicycle,
the heart, a volcano and a wind turbine. They show at once, in local and cloud mode alike. Anything else is built
while the companion talks (see [ARCHITECTURE.md](ARCHITECTURE.md#notes-and-models)).

This page is for anyone adding or improving a library model.

## How a library model is used

1. The brain names a thing: `<show model="light bulb"/>`, or `<build title="Light bulb">…</build>`.
2. The backend looks the name up among the prefabs and library models (`find_model` in
   [`kit/catalog.py`](../backend/src/clicky/kit/catalog.py)). The match ignores case, punctuation, a leading article
   and a plural, and it also accepts a longer name that ends with a known one ("old tungsten light bulb").
3. On a match, the model directive carries the model's parts. The extension's kit assembles them at once, when the
   voice reaches the tag. Without a match, the codegen model builds the thing part by part, as before.
4. While the model shows, each labelled part lights up when the speech says its label, its name or one of its
   aliases. The rest of the model fades to a ghost, so parts inside a shell show through.

## The file

One JSON file per model, named after its id:

```json
{
  "id": "tungsten-light-bulb",
  "title": "Tungsten light bulb",
  "aliases": ["light bulb", "incandescent bulb", "bulb"],
  "parts": [
    {"name": "screw-base", "shape": "cylinder", "size": [0.72, 1.6], "at": [0, -2.0, 0], "material": "brass",
     "label": "Screw base", "aliases": ["screw cap", "metal base"]},
    {"name": "filament", "shape": "helix", "size": [0.09, 1.44, 12], "at": [0, 1.5, 0], "rotate": [0, 0, 90],
     "material": "glow-orange", "label": "Tungsten filament", "aliases": ["tungsten", "coil"]}
  ]
}
```

- **id:** lowercase-with-hyphens, at most 40 characters, the same as the file name.
- **title:** the thing's plain name.
- **aliases:** other names people use for it. Use singular forms, with no articles. Avoid words that would steal a
  different thing (don't give "fuel cell" the alias "cell"). A name already used by a prefab or another library
  model is reported as a clash.
- **parts:** 4 to 40 parts (most models use 12-30). Each one is a kit part, the same `PartSpec` that live builds
  use ([`protocol/kit.py`](../backend/src/clicky/protocol/kit.py)), plus optional `aliases`.
  - Parts with a `label` are the named parts: they light up and get numbered labels. Label the 4-15 parts an
    explanation would name, in two or three words.
  - Unlabelled parts are structure.
  - Part `aliases` are the other words a speaker might use for that part ("tungsten", "coil"). Vague words such as
    "body", "base" or "center" never light anything up.

## Space, shapes and placement

- **Space.** y is up and the front faces +z. The camera looks from the front, a little from the right and above,
  and sways gently. Center the model on 0,0,0, and make its largest dimension 5-9 units (tests require it to be
  between 2 and 24).
- **Shapes and `size`:**

  | Shape | `size` |
  |---|---|
  | box | [w, h, d] |
  | sphere | [r] |
  | cylinder, cone | [r, h] |
  | capsule | [r, h] (h is the straight middle: the whole capsule is h + 2r long) |
  | torus | [radius, tube] |
  | ring | [inner, outer] (a flat washer) |
  | disc | [r] (flat) |
  | gear | [radius, thickness, teeth] |
  | blades | [radius, count] (a fan or rotor) |
  | helix | [radius, height, turns] (a coil) |
  | arrow | [length] (points along +y) |
  | tube | [thickness], along `points` (a smooth curve through them, 2-32 points) |
  | lathe | spun around y from the profile `points` ([radius, y, 0], 2-32 of them); a thin surface, so `size` doesn't matter (close the profile on the axis for a solid look) |

- **Round shapes** (cylinder, cone, capsule, torus, ring, disc, gear, blades, helix, lathe) have their axis along y.
  - `rotate` is in degrees, in the order x, then y, then z.
  - `[90, 0, 0]` points the axis at the viewer (+z), and `[-90, 0, 0]` points it away.
  - `[0, 0, 90]` lays the axis along x.
- **A lathe** is centered on its own height. To keep the profile's y values as world positions, set `at` y to the
  middle of the profile's y range.
- **See-through parts** (glass, water, glows) don't hide what is behind them. Glass and water draw last, so a glow
  inside a shell shows. Several nested shells still wash out what is deep inside: one shell is usually enough.
- **A tube** goes through its points with rounded corners. Use separate two-point tubes for sharp corners, such as
  the bars of a bicycle frame.
- **`parent`:** the name of an earlier part. A child's `at` and `rotate` are relative to its parent, so it moves
  with the parent. When the parent is named, the child lights up with it.
  - Use parents for parts that turn together (spokes in a wheel, a sprocket on an axle).
  - Use them to group repeated pieces under one labelled part (the two lead wires of a bulb). The label points at
    the labelled piece itself (for a tube, the middle of its path), so make that the piece to point at.
  - To keep world coordinates, parent to a part placed at 0,0,0 with no rotation.

## Materials and motion

- **Materials:**
  - `steel`, `dark-steel`, `copper`, `brass`
  - `glass` (translucent, tinted)
  - `rubber`
  - `plastic-red`, `plastic-blue`, `plastic-green`, `plastic-yellow`, `plastic-white`, `plastic-black`
  - `glow-blue`, `glow-orange` (translucent, lit: light, heat, flames, current, signals)
  - `water`, `leaf`

  There are no custom colors. Use the plastics for color coding, as a textbook does: arteries red and veins blue,
  hot red and cold blue.
- **Motion** shows the mechanism. Keep speeds gentle (0.2-1; as slow as 0.02 for a galaxy). A negative speed runs the other way (meshing gears,
  a belt's two pulleys). An optional `phase` (0-1, a fraction of a cycle)
  gives a part a head start, so pistons fire in turn and a diaphragm moves against the lungs.

  | Motion | What it does |
  |---|---|
  | `{"type": "spin", "axis": "y", "speed": 0.4}` | Turns about the part's own axis. Positive is counterclockwise looking down the axis, so a wheel with `rotate` `[-90, 0, 0]` turns clockwise seen from the front, as when rolling to the right. |
  | `oscillate` | Moves the part back and forth along its axis by `amount` (pistons, valves). |
  | `swing` | Rocks the part about its own axis by up to `amount` radians either way (a pendulum, a wing, steered wheels). It turns about the part's own center, so hang a pendulum from a small pivot part at the top that swings, with the rod and bob as its children. |
  | `orbit` | Circles the parent's origin (or the center) at radius `amount`, or, with `amount` 0, at the part's own distance from it (wider than 3 units: moons, planets). |
  | `pulse` | Grows and shrinks (a beating heart, a breathing lung). |
  | `flow` (tubes only) | Sends glowing beads along a wire, or bands along a thick pipe, in the order of its points (current, blood, water, air). They are orange on a `glow-orange` tube, blue otherwise. |

## What makes a good library model

- **Recognizable at a glance**, with true proportions and sensible colors. Natural things (organs, animals,
  cells) are schematic teaching models made from capsules, spheres, lathes and tubes, in textbook colors.
- **Shows how it works.** It has the parts an explanation names, and the motion that makes it work. Inner parts
  may sit inside a glass or opaque shell: they show through when they are named.
- **Systems and processes** (the water cycle, the seasons, a power grid) become a small diorama, with arrows for
  what flows.
- **Molecules** use ball-and-stick colors: carbon black, hydrogen white, oxygen red, nitrogen blue, chlorine green.
- **Draw big parts first**, then details. Nothing floats loose unless it should (orbits, exploded views).

## Checking a model

From `backend/`:

```bash
uv run python -m clicky.kit.library --check [id ...]    # schema, structure and name clashes
```

From `extension/`:

```bash
node scripts/render-library.mjs <id> [<id> ...] --sheet=<name>  # PNGs and a contact sheet
node scripts/render-library.mjs <id> --labels                   # with labels
node scripts/render-library.mjs <id> --focus=<part>             # one part lit, the rest faded
```

Images go to `extension/test-results/library/`. The unit tests load every library file
(`backend/tests/test_library.py`; `extension/tests/unit/library.test.ts` assembles each model in the kit and checks
its size).
