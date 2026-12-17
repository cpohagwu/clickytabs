"""The 3D parts kit on the wire: one part of a model the codegen model built (`model.part`).

A build is data, never code: a list of named parts made from a fixed set of shapes and materials that the
extension's kit (extension/src/lib/kit/) draws. The backend validates and clamps every part before sending it; the
extension checks the shape again before drawing.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

Shape = Literal[
    "box", "sphere", "cylinder", "cone", "torus", "ring", "disc", "capsule", "tube", "lathe", "gear", "blades",
    "helix", "arrow",
]
Material = Literal[
    "steel", "dark-steel", "copper", "brass", "glass", "rubber", "plastic-red", "plastic-blue", "plastic-green",
    "plastic-yellow", "plastic-white", "plastic-black", "glow-blue", "glow-orange", "water", "leaf",
]
MotionKind = Literal["spin", "oscillate", "orbit", "pulse", "flow", "swing"]
Axis = Literal["x", "y", "z"]

PART_NAME_PATTERN = r"^[a-z0-9][a-z0-9-]{0,39}$"
MAX_SIZE_VALUES = 3
MAX_POINTS = 32
MAX_PARTS = 40
EXTENT = 10.0                          # positions stay within +-EXTENT; sizes within [MIN_SIZE, EXTENT]
MIN_SIZE = 0.01
MIN_SPEED = 0.02

Vec3 = tuple[float, float, float]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PartMotion(_Model):
    type: MotionKind
    axis: Axis = "y"
    speed: float = Field(default=1.0, ge=-5.0, le=5.0)    # turns or cycles per second, roughly; negative: reversed
    amount: float = Field(default=0.5, ge=0.0, le=3.0)    # oscillate: distance; orbit: radius; pulse: scale;
    #                                                       swing: angle either way, in radians
    phase: float = Field(default=0.0, ge=0.0, le=1.0)     # a head start, as a fraction of a cycle (pistons in turn)

    @field_validator("speed")
    @classmethod
    def _moving(cls, value: float) -> float:
        if abs(value) < MIN_SPEED:
            raise ValueError(f"speed must be at least {MIN_SPEED} either way")
        return value


class PartSpec(_Model):
    """One part. `size` depends on the shape: box [w, h, d]; sphere [r]; cylinder, cone, capsule [r, h]; torus
    [radius, tube]; ring [inner, outer]; disc [r]; gear [radius, thickness, teeth]; blades [radius, count];
    helix [radius, height, turns]; arrow [length]; tube [thickness] along `points`; lathe [thickness] around the
    profile `points` (x = radius, y = height)."""

    name: str = Field(pattern=PART_NAME_PATTERN)
    shape: Shape
    size: list[float] = Field(default_factory=lambda: [1.0])
    points: list[Vec3] | None = None
    at: Vec3 = (0.0, 0.0, 0.0)
    rotate: Vec3 = (0.0, 0.0, 0.0)                         # degrees
    material: Material = "steel"
    label: str | None = Field(default=None, max_length=40)
    motion: PartMotion | None = None
    parent: str | None = Field(default=None, pattern=PART_NAME_PATTERN)

    @field_validator("size")
    @classmethod
    def _size(cls, value: list[float]) -> list[float]:
        # Validators, not max_length: a bounded array would generate a union of every tuple length in TypeScript.
        if not 1 <= len(value) <= MAX_SIZE_VALUES:
            raise ValueError(f"1 to {MAX_SIZE_VALUES} size values")
        return value

    @field_validator("points")
    @classmethod
    def _points(cls, value: list[Vec3] | None) -> list[Vec3] | None:
        if value is not None and not 2 <= len(value) <= MAX_POINTS:
            raise ValueError(f"2 to {MAX_POINTS} points")
        return value
