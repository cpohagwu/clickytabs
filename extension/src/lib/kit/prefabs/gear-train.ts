/**
 * Three spur gears in a row on a mounting bracket: a large driver (28 teeth, with a crank), a small idler (12) and a
 * medium driven gear (18). All share one module, so the teeth truly mesh; each gear turns the other way from its
 * neighbour at a speed inversely proportional to its tooth count. Arrows show each gear's direction.
 */
import * as THREE from 'three';

import { material, surface } from '../materials';
import { ModelBuilder } from '../model';
import type { PrefabDef } from './index';

const PARTS = ['driver-gear', 'idler-gear', 'driven-gear', 'teeth', 'shafts'] as const;

const TAU = Math.PI * 2;
const MODULE = 0.14;                       // pitch diameter per tooth: equal for all gears, or they could not mesh
const RIM = 0.36;                          // face width
const DRIVER_SPEED = -0.42;                // rad/s, clockwise seen from the front

interface GearSpec {
  part: 'driver-gear' | 'idler-gear' | 'driven-gear';
  teeth: number;
  color: number;
  holes: number;
}

const GEARS: GearSpec[] = [
  { part: 'driver-gear', teeth: 28, color: 0xdaa53c, holes: 6 },
  { part: 'idler-gear', teeth: 12, color: 0x3fa9c9, holes: 0 },
  { part: 'driven-gear', teeth: 18, color: 0xd5653b, holes: 5 },
];

/** The toothed outline (tooth 0 centered on angle 0) with a round hole: the gear's rim. */
function rimShape(teeth: number, holeRadius: number): THREE.Shape {
  const pitch = (MODULE * teeth) / 2;
  const tip = pitch + MODULE;
  const root = pitch - 1.25 * MODULE;
  const step = TAU / teeth;
  const half = (step / 4) * 0.94;          // tooth half-width at the pitch circle: about half the pitch, less backlash
  // A flank, root to tip: radius and angular half-width (an involute-like taper).
  const flank: [number, number][] = [
    [root, half * 1.32], [root + (pitch - root) * 0.55, half * 1.12], [pitch, half], [pitch + MODULE * 0.55, half * 0.8],
    [tip, half * 0.55],
  ];
  const shape = new THREE.Shape();
  const point = (r: number, a: number): [number, number] => [Math.cos(a) * r, Math.sin(a) * r];
  for (let k = 0; k < teeth; k += 1) {
    const c = k * step;
    flank.forEach(([r, w], i) => {
      const [x, y] = point(r, c - w);
      if (k === 0 && i === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    });
    for (let i = flank.length - 1; i >= 0; i -= 1) shape.lineTo(...point(flank[i]![0], c + flank[i]![1]));
    const gapStart = c + flank[0]![1];
    const gapEnd = c + step - flank[0]![1];
    for (let i = 1; i < 4; i += 1) shape.lineTo(...point(root - MODULE * 0.08 * Math.sin((i / 4) * Math.PI), gapStart + ((gapEnd - gapStart) * i) / 4));
  }
  shape.closePath();
  const hole = new THREE.Path();
  hole.absarc(0, 0, holeRadius, 0, TAU, true);
  shape.holes.push(hole);
  return shape;
}

/** The web inside the rim: a disc with a bore and optional lightening holes. */
function webShape(outer: number, bore: number, holes: number): THREE.Shape {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, outer, 0, TAU, false);
  const center = new THREE.Path();
  center.absarc(0, 0, bore, 0, TAU, true);
  shape.holes.push(center);
  if (holes > 0) {
    const ring = (outer + bore) / 2 + 0.05;
    const size = Math.min((outer - bore) * 0.3, (Math.PI * ring) / holes * 0.55);
    for (let i = 0; i < holes; i += 1) {
      const a = (i / holes) * TAU + Math.PI / holes;
      const path = new THREE.Path();
      path.absarc(Math.cos(a) * ring, Math.sin(a) * ring, size, 0, TAU, true);
      shape.holes.push(path);
    }
  }
  return shape;
}

function extrude(shape: THREE.Shape, depth: number, bevel: number): THREE.BufferGeometry {
  const geometry = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel,
    bevelSegments: 2, curveSegments: 32 });
  geometry.translate(0, 0, -depth / 2);
  return geometry;
}

/** A curved arrow in the xy plane around the origin: from angle a0 sweeping `sweep` (sign = direction). */
function arcArrow(radius: number, a0: number, sweep: number): THREE.BufferGeometry {
  const points: THREE.Vector3[] = [];
  for (let i = 0; i <= 24; i += 1) {
    const a = a0 + (sweep * i) / 24;
    points.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
  }
  const body = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 32, 0.045, 8, false);
  const end = a0 + sweep;
  const head = new THREE.ConeGeometry(0.13, 0.3, 16);
  // Cone points along +y; turn it to the arc's tangent at the end (the direction of travel).
  const tangent = Math.atan2(Math.cos(end) * Math.sign(sweep), -Math.sin(end) * Math.sign(sweep));
  head.rotateZ(tangent - Math.PI / 2);
  head.translate(Math.cos(end) * radius, Math.sin(end) * radius, 0);
  const merged = new THREE.BufferGeometry();
  const a = body.toNonIndexed();
  const b = head.toNonIndexed();
  for (const name of ['position', 'normal'] as const) {
    const x = a.getAttribute(name).array as Float32Array;
    const y = b.getAttribute(name).array as Float32Array;
    const both = new Float32Array(x.length + y.length);
    both.set(x);
    both.set(y, x.length);
    merged.setAttribute(name, new THREE.BufferAttribute(both, 3));
  }
  return merged;
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);

  // Centers in a row: neighbours sit one pitch radius plus the other apart.
  const radii = GEARS.map((g) => (MODULE * g.teeth) / 2);
  const centers: number[] = [0];
  for (let i = 1; i < GEARS.length; i += 1) centers.push(centers[i - 1]! + radii[i - 1]! + radii[i]!);
  const shift = (centers[0]! - radii[0]! + centers[2]! + radii[2]!) / 2;
  const xs = centers.map((c) => c - shift);
  const Y = 0.25;

  // --- Bracket: a slotted bar behind the gears on two legs, standing on a base plate (structure).
  const bracket = new THREE.Shape();
  const left = xs[0]! - 0.55;
  const right = xs[2]! + 0.55;
  bracket.absarc(left, 0, 0.55, Math.PI / 2, 1.5 * Math.PI, false);
  bracket.absarc(right, 0, 0.55, -Math.PI / 2, Math.PI / 2, false);
  bracket.closePath();
  const plateLook = (): THREE.MeshStandardMaterial => surface(0x3d4a63, { metalness: 0.35, roughness: 0.45 });
  b.mesh(null, extrude(bracket, 0.16, 0.03), plateLook(), { parent: turn, at: [0, Y, -0.62] });
  const baseY = Y - radii[0]! - MODULE - 0.35;
  for (const x of [xs[0]! - 0.55, xs[2]! + 0.55]) {
    b.mesh(null, new THREE.BoxGeometry(0.34, Y - baseY, 0.16), plateLook(), { parent: turn, at: [x, (Y + baseY) / 2, -0.62] });
  }
  b.mesh(null, new THREE.BoxGeometry(xs[2]! - xs[0]! + 2.6, 0.2, 1.7), surface(0x2f384b, { metalness: 0.3, roughness: 0.5 }),
    { parent: turn, at: [(xs[0]! + xs[2]!) / 2, baseY - 0.1, -0.25] });

  // --- Gears: a toothed rim (also filed under "teeth"), a web with lightening holes, a hub; shaft and nut turn too.
  const spinners: THREE.Group[] = [];
  GEARS.forEach((gear, i) => {
    const pitch = radii[i]!;
    const root = pitch - 1.25 * MODULE;
    const group = b.group(gear.part, { parent: turn, at: [xs[i]!, Y, 0] });
    const look = (): THREE.MeshStandardMaterial => surface(gear.color, { metalness: 0.55, roughness: 0.32 });
    const rim = b.mesh(gear.part, extrude(rimShape(gear.teeth, root - 0.17), RIM - 0.04, 0.02), look(), { parent: group });
    b.tag('teeth', rim);
    b.mesh(gear.part, extrude(webShape(root - 0.15, 0.16, gear.holes), 0.16, 0.02), look(), { parent: group });
    b.mesh(gear.part, new THREE.CylinderGeometry(0.34, 0.34, RIM + 0.14, 32), look(), { parent: group, rotate: [90, 0, 0] });
    // Shaft through the hub into the bracket, and a hex nut on the front.
    b.mesh('shafts', new THREE.CylinderGeometry(0.15, 0.15, 1.15, 24), material('steel'), { parent: group, at: [0, 0, -0.27], rotate: [90, 0, 0] });
    b.mesh('shafts', new THREE.CylinderGeometry(0.26, 0.26, 0.16, 6), material('steel'), { parent: group, at: [0, 0, 0.33], rotate: [90, 0, 0] });
    spinners.push(group);
  });

  // A crank handle on the driver: it is the gear that is turned by hand.
  const driver = spinners[0]!;
  b.mesh('driver-gear', new THREE.BoxGeometry(1.25, 0.2, 0.1), surface(0x8c5a2b, { roughness: 0.5 }), { parent: driver, at: [0.55, 0, 0.45] });
  b.mesh('driver-gear', new THREE.CylinderGeometry(0.13, 0.13, 0.5, 20), surface(0xb5402e, { roughness: 0.45 }),
    { parent: driver, at: [1.1, 0, 0.72], rotate: [90, 0, 0] });

  // Direction arrows above each gear (decor): clockwise, anticlockwise, clockwise.
  GEARS.forEach((gear, i) => {
    const direction = i % 2 === 0 ? -1 : 1;
    const r = radii[i]! + MODULE + 0.3;
    const sweep = direction * Math.min(1.0, 1.25 / r);
    const arrow = b.mesh(null, arcArrow(r, Math.PI / 2 - sweep / 2, sweep),
      new THREE.MeshBasicMaterial({ color: 0x6fb8ff, transparent: true, opacity: 0.85 }), { parent: turn, at: [xs[i]!, Y, 0.1] });
    arrow.userData.kitDecor = true;
    void gear;
  });

  // Labels: each gear on its web, the teeth where driver and idler mesh, the shafts at the driven gear's nut.
  b.anchorAt('driver-gear', b.group(null, { parent: turn, at: [xs[0]! - 0.55, Y + 0.95, 0.15] }));
  b.anchorAt('idler-gear', b.group(null, { parent: turn, at: [xs[1]!, Y - 0.45, 0.15] }));
  b.anchorAt('driven-gear', b.group(null, { parent: turn, at: [xs[2]! + 0.6, Y - 0.55, 0.15] }));
  b.anchorAt('teeth', b.group(null, { parent: turn, at: [xs[0]! + radii[0]!, Y + 0.08, 0.2] }));
  b.anchorAt('shafts', b.group(null, { parent: turn, at: [xs[2]!, Y, 0.42] }));

  // Phases: where neighbours meet (the left gear at angle 0, the right at angle pi), a tooth must face a gap.
  const steps = GEARS.map((g) => TAU / g.teeth);
  const base: number[] = [0];
  for (let i = 1; i < GEARS.length; i += 1) {
    const facing = (((-base[i - 1]! / steps[i - 1]!) % 1) + 1) % 1;   // 0: a tooth faces the next gear, 0.5: a gap
    base.push(Math.PI - (0.5 - facing) * steps[i]!);
  }
  let turned = 0;
  let time = 0;
  const pose = (): void => {
    spinners.forEach((group, i) => {
      // Rolling contact: each gear turns the other way, by the driver's angle times 28 over its own tooth count.
      const ratio = GEARS[0]!.teeth / GEARS[i]!.teeth;
      group.rotation.z = base[i]! + turned * ratio * (i % 2 === 0 ? 1 : -1);
    });
  };
  pose();
  b.every((dt) => {
    time += dt;
    turned += DRIVER_SPEED * dt;
    pose();
    turn.rotation.y = 0.24 * Math.sin(time * 0.25);
  });
  return b.done();
}

export const gearTrain: PrefabDef = { id: 'gear-train', parts: PARTS, steps: [], build };
