/**
 * A vertical stretch of DNA, turning slowly: two sugar-phosphate backbones wound into a right-handed double helix (ten
 * base pairs per turn, strands offset so the major and minor grooves show), and base-pair rungs between them. Each rung
 * is two flat bases that meet in the middle: adenine with thymine, guanine with cytosine; the purines (A, G) are longer.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

import { surface } from '../materials';
import { ModelBuilder } from '../model';
import type { PrefabDef } from './index';

const PARTS = ['backbone', 'base-pairs', 'adenine', 'thymine', 'guanine', 'cytosine'] as const;

type Base = 'adenine' | 'thymine' | 'guanine' | 'cytosine';

const R = 1.3;                         // helix radius (backbone centers)
const RISE = 0.34;                     // height per base pair
const TWIST = (Math.PI * 2) / 10;      // ten base pairs per turn
const GROOVE = (150 * Math.PI) / 180;  // angle between the two strands at one rung (180 would be a plain ladder)
const PAIRS = 23;
const SPIN = 0.32;                     // rad/s
const INSET = 0.1;                     // rungs start just inside the backbone tube
const GAP = 0.07;                      // between the two bases of a pair (where the hydrogen bonds are)

const COLORS: Record<Base, number> = { adenine: 0xc8302a, thymine: 0xe39a00, guanine: 0x178c4a, cytosine: 0x1f56c8 };
const PARTNER: Record<Base, Base> = { adenine: 'thymine', thymine: 'adenine', guanine: 'cytosine', cytosine: 'guanine' };
const PURINE: Record<Base, boolean> = { adenine: true, thymine: false, guanine: true, cytosine: false };

/** A fixed, varied sequence (deterministic), strand 1 read from the bottom. */
function sequence(): Base[] {
  const order: Base[] = ['adenine', 'guanine', 'thymine', 'cytosine'];
  let seed = 5;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  // Mixed, never three of a kind in a row.
  const out: Base[] = [];
  while (out.length < PAIRS) {
    const next = order[Math.floor(random() * 4)]!;
    if (out.length >= 2 && out[out.length - 1] === next && out[out.length - 2] === next) continue;
    out.push(next);
  }
  return out;
}

function strandPoint(strand: 0 | 1, t: number, target = new THREE.Vector3()): THREE.Vector3 {
  // t counts base pairs from the bottom (fractional along the backbone). Right-handed: angle grows with height.
  const angle = t * TWIST + (strand === 1 ? GROOVE : 0);
  return target.set(Math.cos(angle) * R, (t - (PAIRS - 1) / 2) * RISE, -Math.sin(angle) * R);
}

class StrandCurve extends THREE.Curve<THREE.Vector3> {
  constructor(private readonly strand: 0 | 1) {
    super();
  }

  override getPoint(u: number, target = new THREE.Vector3()): THREE.Vector3 {
    return strandPoint(this.strand, -0.6 + u * (PAIRS - 1 + 1.2), target);
  }
}

function build() {
  const b = new ModelBuilder();
  const helix = b.group(null);

  // --- Backbones: a tube per strand with a bead (phosphate) at every nucleotide.
  const tubeLook = (): THREE.MeshStandardMaterial => surface(0x9a8af0, { roughness: 0.35, metalness: 0.15 });
  const beadLook = (): THREE.MeshStandardMaterial => surface(0x6a4fd0, { roughness: 0.3, metalness: 0.15 });
  const beads = new THREE.InstancedMesh(new THREE.SphereGeometry(0.19, 20, 14), beadLook(), PAIRS * 2);
  const matrix = new THREE.Matrix4();
  const p = new THREE.Vector3();
  for (const strand of [0, 1] as const) {
    b.mesh('backbone', new THREE.TubeGeometry(new StrandCurve(strand), 320, 0.11, 12, false), tubeLook(), { parent: helix });
    for (let i = 0; i < PAIRS; i += 1) beads.setMatrixAt(strand * PAIRS + i, matrix.makeTranslation(strandPoint(strand, i + 0.5, p)));
  }
  helix.add(beads);
  b.tag('backbone', beads);
  beads.computeBoundingBox();

  // --- Bases: one instanced mesh per kind, each instance a flat rounded slab along its half of the rung.
  const seq = sequence();
  const chord = 2 * R * Math.sin(GROOVE / 2);
  const usable = chord - 2 * INSET - GAP;
  const halves: Record<Base, THREE.Matrix4[]> = { adenine: [], thymine: [], guanine: [], cytosine: [] };
  const centers: Record<Base, THREE.Vector3[]> = { adenine: [], thymine: [], guanine: [], cytosine: [] };
  const a = new THREE.Vector3();
  const c = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const Y = new THREE.Vector3(0, 1, 0);
  seq.forEach((first, i) => {
    const pair: [Base, Base] = [first, PARTNER[first]];
    strandPoint(0, i, a);
    strandPoint(1, i, c);
    direction.subVectors(c, a).normalize();
    quaternion.setFromAxisAngle(Y, Math.atan2(-direction.z, direction.x));   // rungs are level: turn about y only
    const lengths = pair.map((base) => usable * (PURINE[base] ? 0.56 : 0.44));
    // Strand 1's base runs from its backbone toward the middle, strand 2's from the other side.
    const start1 = a.clone().addScaledVector(direction, INSET + lengths[0]! / 2);
    const start2 = c.clone().addScaledVector(direction, -(INSET + lengths[1]! / 2));
    [start1, start2].forEach((center, k) => {
      const base = pair[k]!;
      halves[base].push(new THREE.Matrix4().compose(center, quaternion, new THREE.Vector3(1, 1, 1)));
      centers[base].push(center.clone());
    });
  });
  const BASES: Base[] = ['adenine', 'thymine', 'guanine', 'cytosine'];
  for (const base of BASES) {
    const length = usable * (PURINE[base] ? 0.56 : 0.44);
    const slab = new RoundedBoxGeometry(length, 0.19, 0.3, 2, 0.06);
    const mesh = new THREE.InstancedMesh(slab, surface(COLORS[base], { roughness: 0.45, metalness: 0.05 }), halves[base].length);
    halves[base].forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.computeBoundingBox();
    helix.add(mesh);
    b.tag(base, mesh);
    b.tag('base-pairs', mesh);
  }

  // Labels: each base at a different height, near the front when the model appears (they turn with the helix).
  const front = new THREE.Vector3(0.38, 0, 0.92);
  const pick = (base: Base, y: number): THREE.Vector3 => centers[base].reduce((best, v) =>
    v.dot(front) * 1.2 - Math.abs(v.y - y) > best.dot(front) * 1.2 - Math.abs(best.y - y) ? v : best);
  const span = (PAIRS - 1) * RISE;
  const heights: Record<Base, number> = { adenine: span * 0.38, thymine: span * 0.12, guanine: -span * 0.12, cytosine: -span * 0.36 };
  for (const base of BASES) {
    const at = pick(base, heights[base]);
    b.anchorAt(base, b.group(null, { parent: helix, at: [at.x, at.y, at.z] }));
  }
  const strandFront = Array.from({ length: PAIRS }, (_, i) => strandPoint(0, i + 0.5)).reduce((best, v) =>
    v.dot(front) - Math.abs(v.y - span * 0.42) > best.dot(front) - Math.abs(best.y - span * 0.42) ? v : best);
  b.anchorAt('backbone', b.group(null, { parent: helix, at: [strandFront.x, strandFront.y, strandFront.z] }));

  b.every((dt) => {
    helix.rotation.y += SPIN * dt;
  });
  return b.done();
}

export const dna: PrefabDef = { id: 'dna', parts: PARTS, steps: [], build };
