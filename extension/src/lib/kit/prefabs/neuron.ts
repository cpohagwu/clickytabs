/**
 * A neuron lying left to right: branching dendrites around the cell body (soma, see-through so its nucleus shows), a
 * long axon wrapped in myelin segments with bare gaps between them (nodes of Ranvier), and axon terminals ending in
 * knobs. A glowing nerve signal starts in the cell body, runs down the axon, splits into the terminals and repeats.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { surface } from '../materials';
import { ModelBuilder, smooth } from '../model';
import { curveThrough } from '../shapes';
import type { PrefabDef } from './index';

const PARTS = ['dendrites', 'cell-body', 'nucleus', 'axon', 'myelin', 'axon-terminals', 'signal'] as const;

const TAU = Math.PI * 2;
const SOMA = new THREE.Vector3(-2.35, 0.1, 0);
const SOMA_R = 0.8;
const AXON_R = 0.11;
const MYELIN_R = 0.27;
const CYCLE = 4.8;                         // seconds per nerve signal

const BODY = 0x6440c4;

/**
 * A tube along a stretch (u0..u1 of arc length) of a curve, its radius following radius(s) for s = 0..1 along the
 * stretch. Same layout and winding as three's TubeGeometry, with a twist-free frame.
 */
function taperedTube(curve: THREE.Curve<THREE.Vector3>, radius: (s: number) => number, segments = 28, radial = 10, u0 = 0,
  u1 = 1): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const point = new THREE.Vector3();
  const tangent = new THREE.Vector3();
  const previous = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const binormal = new THREE.Vector3();
  const axis = new THREE.Vector3();
  curve.getTangentAt(u0, previous);
  normal.set(0, 0, 1);
  if (Math.abs(previous.z) > 0.9) normal.set(0, 1, 0);
  binormal.crossVectors(previous, normal).normalize();
  normal.crossVectors(binormal, previous).normalize();
  for (let i = 0; i <= segments; i += 1) {
    const s = i / segments;
    const u = u0 + (u1 - u0) * s;
    curve.getPointAt(u, point);
    curve.getTangentAt(u, tangent);
    axis.crossVectors(previous, tangent);
    if (axis.lengthSq() > 1e-12) normal.applyAxisAngle(axis.normalize(), Math.acos(Math.min(Math.max(previous.dot(tangent), -1), 1)));
    binormal.crossVectors(tangent, normal).normalize();
    normal.crossVectors(binormal, tangent).normalize();
    previous.copy(tangent);
    const r = radius(s);
    for (let j = 0; j <= radial; j += 1) {
      const v = (j / radial) * TAU;
      const sin = Math.sin(v);
      const cos = -Math.cos(v);
      const nx = cos * normal.x + sin * binormal.x;
      const ny = cos * normal.y + sin * binormal.y;
      const nz = cos * normal.z + sin * binormal.z;
      normals.push(nx, ny, nz);
      positions.push(point.x + r * nx, point.y + r * ny, point.z + r * nz);
    }
  }
  for (let i = 1; i <= segments; i += 1) {
    for (let j = 1; j <= radial; j += 1) {
      const a = (radial + 1) * (i - 1) + (j - 1);
      const b = (radial + 1) * i + (j - 1);
      const c = (radial + 1) * i + j;
      const d = (radial + 1) * (i - 1) + j;
      indices.push(a, b, d, b, c, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return geometry;
}

function ball(r: number, at: THREE.Vector3, w = 14, h = 10): THREE.BufferGeometry {
  const geometry = new THREE.SphereGeometry(r, w, h);
  geometry.deleteAttribute('uv');
  return geometry.translate(at.x, at.y, at.z);
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  let seed = 23;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const jitter = (amount: number): THREE.Vector3 => new THREE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(amount);

  // --- Cell body: a lumpy, see-through blob drawn out toward the axon; the nucleus (with its nucleolus) inside.
  const soma = new THREE.SphereGeometry(SOMA_R, 48, 32);
  const position = soma.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < position.count; i += 1) {
    v.fromBufferAttribute(position, i);
    const d = v.clone().normalize();
    const lumps = 1 + 0.07 * Math.sin(d.x * 5 + 1) * Math.sin(d.y * 6 + 2) * Math.sin(d.z * 4 + 0.5);
    const hillock = 1 + 0.45 * Math.max(d.x, 0) ** 6;
    v.copy(d).multiplyScalar(SOMA_R * lumps * hillock);
    position.setXYZ(i, v.x, v.y, v.z);
  }
  soma.computeVertexNormals();
  b.mesh('cell-body', soma, surface(0x7a50dc, { opacity: 0.6, roughness: 0.4 }), { parent: turn, at: [SOMA.x, SOMA.y, SOMA.z] });
  b.mesh('nucleus', new THREE.SphereGeometry(0.3, 32, 24), surface(0x4b2a9e, { roughness: 0.4 }),
    { parent: turn, at: [SOMA.x - 0.05, SOMA.y + 0.02, SOMA.z + 0.12] });
  b.mesh('nucleus', new THREE.SphereGeometry(0.11, 20, 14), surface(0xe0559c, { roughness: 0.4 }),
    { parent: turn, at: [SOMA.x + 0.02, SOMA.y + 0.1, SOMA.z + 0.36] });

  // --- Dendrites: a tree of tapering branches radiating from the cell body, away from the axon.
  const pieces: THREE.BufferGeometry[] = [];
  const grow = (start: THREE.Vector3, direction: THREE.Vector3, length: number, r0: number, depth: number): void => {
    const bend = jitter(length * 0.35);
    const end = start.clone().addScaledVector(direction, length).add(bend);
    const curve = curveThrough([start, start.clone().lerp(end, 0.35).add(jitter(length * 0.18)), start.clone().lerp(end, 0.7)
      .add(jitter(length * 0.14)), end].map((p) => [p.x, p.y, p.z] as const));
    const r1 = r0 * 0.6;
    pieces.push(taperedTube(curve, (s) => r0 + (r1 - r0) * s, 20, 8));
    const heading = end.clone().sub(start).normalize();
    if (depth >= 2) {
      pieces.push(ball(r1 * 1.25, end, 10, 8));
      return;
    }
    const side = new THREE.Vector3().crossVectors(heading, new THREE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5)).normalize();
    for (const sign of [-1, 1]) {
      const child = heading.clone().applyAxisAngle(side, sign * (0.42 + random() * 0.25));
      grow(end, child, length * (0.66 + random() * 0.12), r1, depth + 1);
    }
  };
  const PRIMARY = 7;
  const primaries: THREE.Vector3[] = [];
  for (let k = 0; k < PRIMARY; k += 1) {
    const around = (k / PRIMARY) * TAU + 0.4 + (random() - 0.5) * 0.5;
    const away = 0.95 + random() * 0.55;              // angle from the -x axis
    const direction = new THREE.Vector3(-Math.cos(away), Math.sin(away) * Math.cos(around), Math.sin(away) * Math.sin(around) * 0.5)
      .normalize();
    const start = SOMA.clone().addScaledVector(direction, SOMA_R * 0.8);
    primaries.push(start.clone().addScaledVector(direction, 0.55));
    grow(start, direction, 0.95 + random() * 0.3, 0.17, 0);
  }
  b.mesh('dendrites', mergeGeometries(pieces), surface(BODY, { roughness: 0.45 }), { parent: turn });
  const upper = primaries.reduce((best, p) => (p.y - p.x * 0.3 + p.z * 0.5 > best.y - best.x * 0.3 + best.z * 0.5 ? p : best));
  b.anchorAt('dendrites', b.group(null, { parent: turn, at: [upper.x, upper.y, upper.z] }));
  b.anchorAt('cell-body', b.group(null, { parent: turn, at: [SOMA.x + 0.25, SOMA.y - 0.55, SOMA.z + 0.35] }));

  // --- Axon: from the hillock on the right of the cell body, gently curving, to the terminals.
  const axon = curveThrough([[SOMA.x + 0.55, SOMA.y, 0], [-1.2, 0.02, 0.05], [-0.2, -0.16, 0.1], [0.9, 0.04, 0], [1.9, 0.14, -0.08],
    [2.55, 0.02, 0]]);
  const axonLength = axon.getLength();
  b.mesh('axon', taperedTube(axon, (s) => AXON_R + 0.16 * Math.max(0, 1 - s * axonLength / 0.5) ** 2, 120, 12), surface(BODY, { roughness: 0.45 }),
    { parent: turn });

  // Myelin: five sheath segments with rounded ends; the gaps between them are the nodes of Ranvier.
  const SEGMENTS = 5;
  const first = 0.55 / axonLength;
  const last = 1 - 0.3 / axonLength;
  const node = 0.17 / axonLength;
  const each = (last - first - node * (SEGMENTS - 1)) / SEGMENTS;
  const myelinLook = (): THREE.MeshStandardMaterial => surface(0xdc8f17, { roughness: 0.42 });
  for (let i = 0; i < SEGMENTS; i += 1) {
    const u0 = first + i * (each + node);
    b.mesh('myelin', taperedTube(axon, (s) => AXON_R + (MYELIN_R - AXON_R) * Math.sqrt(Math.max(0, 1 - (2 * s - 1) ** 8)), 40, 16,
      u0, u0 + each), myelinLook(), { parent: turn });
  }
  const sheath = axon.getPointAt(first + 1.5 * each + node);
  b.anchorAt('myelin', b.group(null, { parent: turn, at: [sheath.x, sheath.y + MYELIN_R, sheath.z] }));
  const gap = axon.getPointAt(first + 3 * each + 2.5 * node);
  b.anchorAt('axon', b.group(null, { parent: turn, at: [gap.x, gap.y, gap.z] }));

  // --- Axon terminals: the axon splits into short branches, each ending in a knob (a synaptic bouton).
  const end = axon.getPointAt(1);
  const terminals: THREE.CatmullRomCurve3[] = [];
  const knobs: THREE.Vector3[] = [];
  const branchPieces: THREE.BufferGeometry[] = [];
  const knobPieces: THREE.BufferGeometry[] = [];
  const TERMINALS = 5;
  for (let k = 0; k < TERMINALS; k += 1) {
    const spread = ((k / (TERMINALS - 1)) - 0.5) * 2;   // -1..1
    const tip = end.clone().add(new THREE.Vector3(0.95 - Math.abs(spread) * 0.3, spread * 0.95, Math.sin(k * 2.3) * 0.45));
    const mid = end.clone().lerp(tip, 0.5).add(new THREE.Vector3(-0.05, spread * 0.12, 0));
    const curve = curveThrough([[end.x - 0.05, end.y, end.z], [mid.x, mid.y, mid.z], [tip.x, tip.y, tip.z]]);
    terminals.push(curve);
    knobs.push(tip);
    branchPieces.push(taperedTube(curve, (s) => AXON_R * (1 - 0.35 * s), 20, 8));
    knobPieces.push(ball(0.18, tip, 20, 14));
  }
  b.mesh('axon-terminals', mergeGeometries(branchPieces), surface(BODY, { roughness: 0.45 }), { parent: turn });
  b.mesh('axon-terminals', mergeGeometries(knobPieces), surface(0xa23acb, { roughness: 0.35 }), { parent: turn });
  b.anchorAt('axon-terminals', b.group(null, { parent: turn, at: [knobs[1]!.x, knobs[1]!.y, knobs[1]!.z] }));

  // --- The nerve signal: one pulse down the axon, then one along each terminal; the knobs flash (decor).
  const signalLook = (): THREE.MeshStandardMaterial => surface(0x22c4ff, { emissive: 0x0a9cff, emissiveIntensity: 0.9, roughness: 0.3 });
  const pulses = Array.from({ length: TERMINALS }, () => b.mesh('signal', new THREE.SphereGeometry(0.3, 24, 16), signalLook(), { parent: turn }));
  const halos = pulses.map(() => {
    const halo = b.mesh(null, new THREE.SphereGeometry(0.5, 20, 14),
      new THREE.MeshBasicMaterial({ color: 0x3fc8ff, transparent: true, opacity: 0.28, depthWrite: false }), { parent: turn });
    halo.userData.kitDecor = true;
    return halo;
  });
  const flashes = knobs.map((k) => {
    const flash = b.mesh(null, new THREE.SphereGeometry(0.32, 20, 14),
      new THREE.MeshBasicMaterial({ color: 0x8ff0ff, transparent: true, opacity: 0, depthWrite: false }), { parent: turn, at: [k.x, k.y, k.z] });
    flash.userData.kitDecor = true;
    return flash;
  });
  b.anchorAt('signal', pulses[0]!);

  const at = new THREE.Vector3();
  const show = (time: number): void => {
    const t = time % CYCLE;
    const charge = smooth(t / 0.5);
    const along = Math.min(Math.max((t - 0.5) / 2.9, 0), 1);
    const out = Math.min(Math.max((t - 3.4) / 0.7, 0), 1);
    pulses.forEach((pulse, k) => {
      let size = 1;
      if (t < 0.5) {
        at.copy(SOMA).add(new THREE.Vector3(0.25, 0, 0.1));
        size = 0.3 + 0.7 * charge;
      } else if (t < 3.4) axon.getPointAt(along, at);
      else if (t < 4.1) terminals[k]!.getPointAt(out, at);
      else {
        terminals[k]!.getPointAt(1, at);
        size = Math.max(0, 1 - (t - 4.1) / 0.3);
      }
      const visible = k === 0 || t >= 3.4;
      pulse.visible = visible && size > 0.01;
      halos[k]!.visible = pulse.visible;
      pulse.position.copy(at);
      halos[k]!.position.copy(at);
      pulse.scale.setScalar(Math.max(size, 0.01));
      halos[k]!.scale.setScalar(Math.max(size, 0.01) * (1 + 0.15 * Math.sin(time * 9)));
    });
    const glow = t >= 4.0 ? Math.max(0, 1 - (t - 4.0) / 0.8) : 0;
    for (const flash of flashes) (flash.material as THREE.MeshBasicMaterial).opacity = 0.55 * glow;
  };
  show(0.9);

  let time = 0.9;                          // start the cycle with the signal already leaving the cell body
  let clock = 0;
  b.every((dt) => {
    time += dt;
    clock += dt;
    show(time);
    turn.rotation.y = 0.24 * Math.sin(clock * 0.25);
  });
  return b.done();
}

export const neuron: PrefabDef = { id: 'neuron', parts: PARTS, steps: [], build };
