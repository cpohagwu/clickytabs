/**
 * Geometry for the kit's shapes. Convention (the build prompt teaches it): round shapes have their axis along y, so a
 * disc or gear lies flat and blades turn like a ceiling fan; every geometry is centered on its own origin.
 *
 * `shapeGeometry` turns a build's PartSpec into geometry, clamping again on this side (the backend already did).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import type { PartSpec } from '../protocol.gen';
import { SHAPES, type ShapeName } from './catalog.gen';

const MAX_EXTENT = 10;

function clampSize(value: number | undefined, fallback: number, low = 0.01, high = MAX_EXTENT): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.abs(value), low), high) : fallback;
}

export function isShapeName(value: unknown): value is ShapeName {
  return typeof value === 'string' && (SHAPES as readonly string[]).includes(value);
}

/** A spur gear: `teeth` trapezoid teeth around a disc, with a hub hole. Axis y. */
export function gearGeometry(radius: number, thickness: number, teeth: number): THREE.BufferGeometry {
  const count = Math.max(6, Math.min(60, Math.round(teeth)));
  const depth = Math.min(radius * 0.18, 0.35);
  const root = radius - depth;
  const shape = new THREE.Shape();
  const step = (Math.PI * 2) / count;
  for (let i = 0; i < count; i += 1) {
    const a = i * step;
    const points: [number, number][] = [
      [root, a], [radius, a + step * 0.18], [radius, a + step * 0.48], [root, a + step * 0.66],
    ];
    points.forEach(([r, angle], j) => {
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r;
      if (i === 0 && j === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    });
  }
  shape.closePath();
  const hole = new THREE.Path();
  hole.absarc(0, 0, Math.max(radius * 0.16, 0.06), 0, Math.PI * 2, true);
  shape.holes.push(hole);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thickness, bevelEnabled: true, bevelSize: Math.min(0.03, thickness * 0.2),
    bevelThickness: Math.min(0.03, thickness * 0.2), bevelSegments: 1, curveSegments: 4,
  });
  geometry.translate(0, 0, -thickness / 2);
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

/** A ring of `count` slightly twisted blades around the y axis (a fan or rotor), with a small hub. */
export function bladesGeometry(radius: number, count: number, width = radius * 0.22): THREE.BufferGeometry {
  const n = Math.max(2, Math.min(24, Math.round(count)));
  const parts: THREE.BufferGeometry[] = [new THREE.CylinderGeometry(radius * 0.14, radius * 0.14, width * 0.6, 20)];
  for (let i = 0; i < n; i += 1) {
    const blade = new THREE.BoxGeometry(radius * 0.86, width * 0.08, width, 6, 1, 1);
    const position = blade.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < position.count; v += 1) {             // twist along the blade, like a propeller
      const x = position.getX(v);
      const twist = (x / radius) * 0.6 + 0.35;
      const y = position.getY(v);
      const z = position.getZ(v);
      position.setY(v, y * Math.cos(twist) - z * Math.sin(twist));
      position.setZ(v, y * Math.sin(twist) + z * Math.cos(twist));
    }
    blade.translate(radius * 0.57, 0, 0);
    blade.rotateY((i / n) * Math.PI * 2);
    parts.push(blade);
  }
  const merged = mergeGeometries(parts.map((g) => g.toNonIndexed()));
  merged.computeVertexNormals();
  return merged;
}

class HelixCurve extends THREE.Curve<THREE.Vector3> {
  constructor(private readonly radius: number, private readonly height: number, private readonly coils: number) {
    super();
  }

  override getPoint(t: number, target = new THREE.Vector3()): THREE.Vector3 {
    const angle = t * this.coils * Math.PI * 2;
    return target.set(Math.cos(angle) * this.radius, (t - 0.5) * this.height, Math.sin(angle) * this.radius);
  }
}

/** A coil spring around the y axis, centered. */
export function helixGeometry(radius: number, height: number, turns: number, thickness = 0.06): THREE.BufferGeometry {
  const coils = Math.max(0.5, Math.min(12, turns));
  return new THREE.TubeGeometry(new HelixCurve(radius, height, coils), Math.ceil(coils * 48), Math.max(0.01, thickness),
    8, false);
}

/** An arrow along +y, centered on its middle. */
export function arrowGeometry(length: number, thickness = 0.06): THREE.BufferGeometry {
  const head = Math.min(length * 0.3, 0.5);
  const shaft = new THREE.CylinderGeometry(thickness, thickness, length - head, 12);
  shaft.translate(0, -head / 2, 0);
  const tip = new THREE.ConeGeometry(thickness * 2.6, head, 16);
  tip.translate(0, length / 2 - head / 2, 0);
  return mergeGeometries([shaft.toNonIndexed(), tip.toNonIndexed()]);
}

/** A smooth curve through points (tubes, flows). */
export function curveThrough(points: readonly (readonly [number, number, number])[]): THREE.CatmullRomCurve3 {
  return new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
}

/** Geometry for one part of a build. */
export function shapeGeometry(spec: Pick<PartSpec, 'shape' | 'size' | 'points'>): THREE.BufferGeometry {
  const size = spec.size ?? [1];
  const a = clampSize(size[0], 1);
  const b = clampSize(size[1], a);
  const c = clampSize(size[2], a);
  switch (spec.shape) {
    case 'box':
      return new THREE.BoxGeometry(a, clampSize(size[1], a), clampSize(size[2], a));
    case 'sphere':
      return new THREE.SphereGeometry(a, 32, 20);
    case 'cylinder':
      return new THREE.CylinderGeometry(a, a, b, 32);
    case 'cone':
      return new THREE.ConeGeometry(a, b, 32);
    case 'capsule':
      return new THREE.CapsuleGeometry(a, b, 8, 20);
    case 'torus': {
      const geometry = new THREE.TorusGeometry(a, clampSize(size[1], a * 0.2), 16, 48);
      geometry.rotateX(Math.PI / 2);
      return geometry;
    }
    case 'ring': {
      const inner = a;
      const outer = Math.max(clampSize(size[1], inner * 1.5), inner + 0.01);
      const geometry = new THREE.RingGeometry(inner, outer, 48);
      geometry.rotateX(-Math.PI / 2);
      return geometry;
    }
    case 'disc': {
      const geometry = new THREE.CircleGeometry(a, 48);
      geometry.rotateX(-Math.PI / 2);
      return geometry;
    }
    case 'gear':
      return gearGeometry(a, clampSize(size[1], 0.3), clampSize(size[2], 16, 6, 60));
    case 'blades':
      return bladesGeometry(a, clampSize(size[1], 3, 2, 24));
    case 'helix':
      return helixGeometry(a, clampSize(size[1], 2), clampSize(size[2], 5, 0.5, 12));
    case 'arrow':
      return arrowGeometry(a);
    case 'tube': {
      const points = spec.points ?? [];
      if (points.length < 2) return new THREE.CylinderGeometry(a * 0.1, a * 0.1, 1, 12);
      return new THREE.TubeGeometry(curveThrough(points), Math.min(200, points.length * 16), a, 12, false);
    }
    case 'lathe': {
      const points = (spec.points ?? []).map(([x, y]) => new THREE.Vector2(Math.max(0, Math.abs(x)), y));
      if (points.length < 2) return new THREE.CylinderGeometry(a, a, 1, 24);
      // A profile written top to bottom would face inward and vanish; either order works.
      if (points[0]!.y > points[points.length - 1]!.y) points.reverse();
      const geometry = new THREE.LatheGeometry(points, 48);
      geometry.computeBoundingBox();
      const box = geometry.boundingBox!;
      geometry.translate(0, -(box.min.y + box.max.y) / 2, 0);
      return geometry;
    }
    default:
      return new THREE.BoxGeometry(c, c, c);
  }
}
