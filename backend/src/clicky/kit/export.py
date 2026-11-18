"""Export the kit catalog for the extension.

    uv run python -m clicky.kit.export          # write backend/kit.catalog.json
    uv run python -m clicky.kit.export --check  # exit 1 if the committed file is stale (drift gate)

The extension generates src/lib/kit/catalog.gen.ts from this file (npm run gen:catalog).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from clicky.kit.catalog import catalog_json

CATALOG_PATH = Path(__file__).resolve().parents[3] / "kit.catalog.json"


def render() -> str:
    return json.dumps(catalog_json(), indent=2, ensure_ascii=False) + "\n"


def write(path: Path = CATALOG_PATH) -> Path:
    path.write_text(render(), encoding="utf-8", newline="\n")
    return path


def is_current(path: Path = CATALOG_PATH) -> bool:
    try:
        return path.read_text(encoding="utf-8") == render()
    except FileNotFoundError:
        return False


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if "--check" in args:
        if is_current():
            print(f"{CATALOG_PATH.name} is up to date")
            return 0
        print(f"{CATALOG_PATH} is stale - run: uv run python -m clicky.kit.export", file=sys.stderr)
        return 1
    print(f"wrote {write()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
