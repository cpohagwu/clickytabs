/**
 * A cutaway animal cell: the upper front quarter is cut away, so the cut faces show the jelly-like cytoplasm and the
 * membrane's edge. Inside: the nucleus (cut open too, with its nucleolus and chromatin), bean-shaped mitochondria with
 * folded cristae, the rough endoplasmic reticulum folded around the nucleus, a Golgi stack budding vesicles, free and
 * ER-bound ribosomes, and lysosomes. The cell rocks gently, keeping the cut toward the viewer.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { surface } from '../materials';
import { ModelBuilder } from '../model';
import { curveThrough } from '../shapes';
import type { PrefabDef } from './index';

const PARTS = ['membrane', 'cytoplasm', 'nucleus', 'nucleolus', 'mitochondria', 'endoplasmic-reticulum', 'golgi', 'ribosomes',
  'lysosomes'] as const;

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const R = 3.4;                             // cell radius
const SKIN = 0.16;                         // membrane thickness as drawn
const NC = new THREE.Vector3(-0.45, 0, 0); // nucleus center, on the line where the two cut planes meet
const NR = 1.15;
// The cell is modelled with the cut where y > 0 and z > 0, then tipped toward the viewer (baked into the geometry, so
// the model is square to the axes when the camera is fitted).
const TILT = new THREE.Matrix4().makeRotationX(22 * DEG);
const TILT_Q = new THREE.Quaternion().setFromRotationMatrix(TILT);
const inCut = (p: THREE.Vector3): boolean => p.y > 0.02 && p.z > 0.02;

/** A sphere without its y > 0, z > 0 quarter. */
function cutSphere(radius: number, w = 72, h = 36): THREE.BufferGeometry {
  const upper = new THREE.SphereGeometry(radius, w / 2, h / 2, Math.PI, Math.PI, 0, Math.PI / 2);
  const lower = new THREE.SphereGeometry(radius, w, h / 2, 0, TAU, Math.PI / 2, Math.PI / 2);
  return mergeGeometries([upper, lower]);
}

const FLOOR = new THREE.Matrix4().makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0));

/**
 * The two half-rings (or half-discs, inner 0) where the cut planes slice a ball: the back wall z = 0 and the floor
 * y = 0. `inset` sets them back from the planes; `overlap` then runs each past the fold so no seam opens between them.
 */
function cutFaces(inner: number, outer: number, inset = 0, overlap = 0): THREE.BufferGeometry {
  const half = (): THREE.BufferGeometry => (inner > 0 ? new THREE.RingGeometry(inner, outer, 72, 1, 0, Math.PI)
    : new THREE.CircleGeometry(outer, 72, 0, Math.PI));
  const wall = half().translate(0, -overlap, -inset);
  const floor = half().applyMatrix4(FLOOR).translate(0, -inset, -overlap);
  return mergeGeometries([wall, floor]);
}

/** A grid surface p(u, v), keeping only the quads outside the cut. */
function sheet(nu: number, nv: number, at: (u: number, v: number) => THREE.Vector3): THREE.BufferGeometry {
  const points: THREE.Vector3[] = [];
  for (let j = 0; j <= nv; j += 1) for (let i = 0; i <= nu; i += 1) points.push(at(i / nu, j / nv));
  const indices: number[] = [];
  for (let j = 0; j < nv; j += 1) {
    for (let i = 0; i < nu; i += 1) {
      const a = j * (nu + 1) + i;
      const quad = [a, a + 1, a + nu + 2, a + nu + 1];
      if (quad.some((k) => inCut(points[k]!))) continue;
      indices.push(quad[0]!, quad[1]!, quad[3]!, quad[1]!, quad[2]!, quad[3]!);
    }
  }
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/** A bean: a capsule bent into a curve and slightly flattened, along y. */
function beanGeometry(radius: number, length: number): THREE.BufferGeometry {
  const geometry = new THREE.CapsuleGeometry(radius, length, 8, 20);
  const position = geometry.attributes.position as THREE.BufferAttribute;
  const half = length / 2 + radius;
  for (let i = 0; i < position.count; i += 1) {
    const y = position.getY(i) / half;
    position.setX(i, position.getX(i) + 0.22 * radius * (1 - y * y) * 2);
    position.setZ(i, position.getZ(i) * 0.82);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** The cristae: a zigzag ridge running along the top (+z) of a bean. */
function cristaeGeometry(radius: number, length: number): THREE.BufferGeometry {
  const points: [number, number, number][] = [];
  const folds = 7;
  const half = length / 2 + radius * 0.35;
  for (let i = 0; i <= folds * 2; i += 1) {
    const y = -half + (i / (folds * 2)) * 2 * half;
    const yy = y / (length / 2 + radius);
    const x = (i % 2 === 0 ? -1 : 1) * radius * 0.62 + 0.22 * radius * (1 - yy * yy) * 2;
    points.push([x, y, Math.sqrt(Math.max(radius * radius - (radius * 0.62) ** 2, 0)) * 0.82 + 0.015]);
  }
  return new THREE.TubeGeometry(curveThrough(points), folds * 10, radius * 0.13, 6, false);
}

/**
 * Framing. The runtime fits the camera to the bounding sphere of the model's axis-aligned box; a ball's box is a cube
 * whose corners lie 1.73 radii out, so the cell would sit small in the frame. Each mesh's box is clipped to a smaller
 * cube around the center instead (boxes only serve framing and label anchors; frustum culling uses bounding spheres).
 */
function frameAsBall(root: THREE.Object3D, half: number): void {
  const cube = new THREE.Box3(new THREE.Vector3(-half, -half, -half), new THREE.Vector3(half, half, half));
  const inverse = new THREE.Matrix4();
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    const local = cube.clone().applyMatrix4(inverse.copy(mesh.matrixWorld).invert());
    const instanced = mesh as unknown as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) {
      instanced.computeBoundingBox();
      instanced.boundingBox!.intersect(local);
    } else {
      mesh.geometry.computeBoundingBox();
      mesh.geometry.boundingBox!.intersect(local);
    }
  });
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  let seed = 41;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const tilted = <T extends THREE.BufferGeometry>(g: T): T => g.applyMatrix4(TILT);
  const tiltPoint = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z).applyMatrix4(TILT);
  /** A mesh at a cell-local position and rotation (degrees). */
  const put = (part: string | null, geometry: THREE.BufferGeometry, look: THREE.Material, at: readonly [number, number, number],
    rotate: readonly [number, number, number] = [0, 0, 0], parent: THREE.Object3D = turn): THREE.Mesh => {
    const mesh = b.mesh(part, geometry, look, { parent });
    mesh.position.copy(tiltPoint(...at));
    mesh.quaternion.copy(TILT_Q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(rotate[0] * DEG, rotate[1] * DEG, rotate[2] * DEG)));
    return mesh;
  };
  const anchor = (part: string, x: number, y: number, z: number): void => {
    const p = tiltPoint(x, y, z);
    b.anchorAt(part, b.group(null, { parent: turn, at: [p.x, p.y, p.z] }));
  };

  // --- Membrane: a see-through skin, with its thickness showing along the cut, and a rounded lip.
  b.mesh('membrane', tilted(cutSphere(R)), surface(0xec7fa4, { opacity: 0.3, roughness: 0.35 }), { parent: turn });
  b.mesh('membrane', tilted(cutFaces(R - SKIN, R)), surface(0xd95a8a, { roughness: 0.5, side: THREE.DoubleSide }), { parent: turn });
  for (const m of [new THREE.Matrix4(), FLOOR]) {
    const lip = new THREE.TorusGeometry(R - SKIN / 2, SKIN * 0.55, 8, 72, Math.PI).applyMatrix4(m);
    b.mesh('membrane', tilted(lip), surface(0xe56c97, { roughness: 0.4 }), { parent: turn });
  }
  anchor('membrane', R * Math.cos(150 * DEG), R * Math.sin(150 * DEG), 0);

  // --- Cytoplasm: the cut faces (set just behind the nucleus faces, so they never fight) and a faint fill.
  b.mesh('cytoplasm', tilted(cutFaces(0, R - SKIN + 0.04, 0.012, 0.04)), surface(0x92cdf2, { opacity: 0.4, roughness: 0.6 }),
    { parent: turn });
  b.mesh('cytoplasm', tilted(cutSphere(R - SKIN - 0.01, 56, 28)), surface(0xb5ddf5, { opacity: 0.14, roughness: 0.6 }), { parent: turn });
  anchor('cytoplasm', 1.25, -0.01, 2.45);

  // --- Nucleus: envelope, nucleoplasm on the cut, chromatin threads; the nucleolus pokes out of the corner.
  const nucleusLook = (): THREE.MeshStandardMaterial => surface(0x7447cf, { roughness: 0.45 });
  b.mesh('nucleus', tilted(cutSphere(NR, 56, 28).translate(NC.x, NC.y, NC.z)), nucleusLook(), { parent: turn });
  b.mesh('nucleus', tilted(cutFaces(0, NR - 0.09).translate(NC.x, NC.y, NC.z)), surface(0xa985ec, { roughness: 0.6, side: THREE.DoubleSide }),
    { parent: turn });
  b.mesh('nucleus', tilted(cutFaces(NR - 0.09, NR).translate(NC.x, NC.y, NC.z)), surface(0x5a33b0, { roughness: 0.5, side: THREE.DoubleSide }),
    { parent: turn });
  const chromatin: THREE.BufferGeometry[] = [];
  for (let k = 0; k < 5; k += 1) {
    const onFloor = k % 2 === 1;
    const points: [number, number, number][] = [];
    let a = 0.4 + random() * 2.3;
    let r = 0.45 + random() * 0.4;
    for (let i = 0; i < 7; i += 1) {
      a += (random() - 0.5) * 0.7;
      r = Math.min(Math.max(r + (random() - 0.5) * 0.25, 0.5), NR - 0.22);
      const u = Math.cos(a) * r;
      const w = Math.abs(Math.sin(a) * r);
      points.push(onFloor ? [NC.x + u, 0.025, w] : [NC.x + u, w, 0.025]);
    }
    chromatin.push(new THREE.TubeGeometry(curveThrough(points), 40, 0.035, 6, false));
  }
  b.mesh('nucleus', tilted(mergeGeometries(chromatin)), surface(0x4d2b98, { roughness: 0.5 }), { parent: turn });
  // Nuclear pores: small dark rings on the envelope.
  const pores: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 46; i += 1) {
    const d = new THREE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5).normalize();
    const p = d.clone().multiplyScalar(NR).add(NC);
    if (inCut(p) || (d.y > -0.05 && d.z > -0.05)) continue;
    pores.push(new THREE.TorusGeometry(0.06, 0.018, 6, 12).lookAt(d).translate(p.x, p.y, p.z));
  }
  b.mesh('nucleus', tilted(mergeGeometries(pores)), surface(0x3d1f86, { roughness: 0.5 }), { parent: turn });
  anchor('nucleus', NC.x - 0.55, 0.62, 0.02);
  const nucleolus = put('nucleolus', new THREE.SphereGeometry(0.42, 32, 24), surface(0xc2367f, { roughness: 0.45 }),
    [NC.x + 0.12, 0.06, 0.06]);
  anchor('nucleolus', NC.x + 0.25, 0.32, 0.3);

  // --- Rough endoplasmic reticulum: pleated sheets folded around the left of the nucleus, studded with ribosomes.
  const erSheets: THREE.BufferGeometry[] = [];
  const ribosomeSpots: THREE.Vector3[] = [];
  for (let k = 0; k < 4; k += 1) {
    const r0 = NR + 0.32 + k * 0.24;
    const a0 = 1.85 + k * 0.08;
    const a1 = 4.35 - k * 0.12;
    const height = 1.5 - k * 0.18;
    const at = (u: number, v: number): THREE.Vector3 => {
      const a = a0 + (a1 - a0) * u;
      const r = r0 + 0.07 * Math.sin(a * 16 + k * 1.3) + 0.05 * Math.sin(v * 6 + k);
      const y = (v - 0.5) * height * (0.8 + 0.2 * Math.sin(a * 3 + k));
      return new THREE.Vector3(NC.x + Math.cos(a) * r, y, Math.sin(a) * r);
    };
    erSheets.push(sheet(90, 10, at));
    for (let i = 0; i < 26; i += 1) {
      const p = at(random(), random());
      const out = new THREE.Vector3(p.x - NC.x, 0, p.z).normalize().multiplyScalar(random() < 0.5 ? 0.06 : -0.06);
      if (!inCut(p)) ribosomeSpots.push(p.add(out));
    }
  }
  b.mesh('endoplasmic-reticulum', tilted(mergeGeometries(erSheets)), surface(0x24a89a, { roughness: 0.45, side: THREE.DoubleSide }),
    { parent: turn });
  anchor('endoplasmic-reticulum', NC.x + Math.cos(3.6) * (NR + 0.9), -0.3, Math.sin(3.6) * (NR + 0.9));

  // --- Mitochondria: beans with their cristae, some poking out of the cut faces, some deeper in.
  const MITO: { at: [number, number, number]; rotate: [number, number, number] }[] = [
    { at: [1.55, 0.06, 1.55], rotate: [-90, 0, 55] },
    { at: [-1.95, 0.04, 1.65], rotate: [-90, 0, -30] },
    { at: [2.15, 1.35, -0.02], rotate: [0, 0, 40] },
    { at: [-1.3, -1.7, 1.55], rotate: [20, 0, 75] },
    { at: [0.9, -1.75, -1.7], rotate: [0, 30, 15] },
    { at: [-0.5, 2.15, -1.2], rotate: [10, 0, 100] },
  ];
  const mitochondria: THREE.Mesh[] = [];
  for (const m of MITO) {
    const body = put('mitochondria', beanGeometry(0.3, 0.75), surface(0xef6f35, { roughness: 0.42 }), m.at, m.rotate);
    b.mesh('mitochondria', cristaeGeometry(0.3, 0.75), surface(0xffc46a, { roughness: 0.4 }), { parent: body });
    mitochondria.push(body);
  }
  b.anchorAt('mitochondria', mitochondria[0]!);

  // --- Golgi apparatus: a stack of curved, flattened sacs facing the nucleus, with vesicles budding off.
  // Each sac is a curved, flattened tube (thin across the stack, broad across it), concave side up; stacked along y.
  const golgi = b.group(null, { parent: turn });
  golgi.position.copy(tiltPoint(1.8, 0.05, 0.95));
  golgi.quaternion.copy(TILT_Q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -25 * DEG, 12 * DEG)));
  const SACS = 5;
  for (let k = 0; k < SACS; k += 1) {
    const arc = 1.45 - Math.abs(k - 2) * 0.16;
    const sac = new THREE.TorusGeometry(0.95, 0.075, 10, 40, arc);
    sac.rotateZ(1.5 * Math.PI - arc / 2);
    sac.translate(0, 0.95, 0);
    sac.scale(1, 1, 3.4);
    b.mesh('golgi', sac, surface(0xf0a924, { roughness: 0.4 }), { parent: golgi, at: [0, k * 0.2, 0] });
  }
  const vesicles: { mesh: THREE.Mesh; from: THREE.Vector3; to: THREE.Vector3; phase: number }[] = [];
  for (let i = 0; i < 4; i += 1) {
    const mesh = b.mesh('golgi', new THREE.SphereGeometry(0.1, 14, 10), surface(0xf6c04a, { roughness: 0.4 }), { parent: golgi });
    const side = i % 2 === 0 ? -1 : 1;
    const from = new THREE.Vector3(side * 0.62, (SACS - 1) * 0.2 + 0.2, (i < 2 ? -0.1 : 0.1));
    vesicles.push({ mesh, from, to: from.clone().add(new THREE.Vector3(side * 0.45, 0.75, 0)), phase: i / 4 });
  }
  b.anchorAt('golgi', golgi);

  // --- Ribosomes: tiny dots, on the ER and free in the cytoplasm (one instanced mesh).
  while (ribosomeSpots.length < 250) {
    const p = new THREE.Vector3(random() * 2 - 1, random() * 2 - 1, random() * 2 - 1).multiplyScalar(R - 0.35);
    if (p.length() > R - 0.35 || inCut(p) || p.distanceTo(NC) < NR + 0.2) continue;
    ribosomeSpots.push(p);
  }
  const ribosomes = new THREE.InstancedMesh(new THREE.SphereGeometry(0.05, 8, 6), surface(0x23307e, { roughness: 0.5 }), ribosomeSpots.length);
  const matrix = new THREE.Matrix4();
  ribosomeSpots.forEach((p, i) => ribosomes.setMatrixAt(i, matrix.makeTranslation(p.clone().applyMatrix4(TILT))));
  turn.add(ribosomes);
  b.tag('ribosomes', ribosomes);
  const onEr = ribosomeSpots.slice(0, 40).reduce((best, p) => (p.z + p.y * 0.5 > best.z + best.y * 0.5 ? p : best));
  anchor('ribosomes', onEr.x, onEr.y, onEr.z);

  // --- Lysosomes: small green sacs of digestive enzymes.
  const LYSO: [number, number, number][] = [[0.25, 0.08, 2.35], [2.55, -0.9, 0.95], [-1.2, 1.45, -0.04], [1.15, 2.1, -1.0]];
  const lysosomes = LYSO.map((at, i) => put('lysosomes', new THREE.SphereGeometry(0.2 + (i % 2) * 0.05, 24, 16),
    surface(0x52b947, { roughness: 0.4 }), at));
  b.anchorAt('lysosomes', lysosomes[0]!);
  void nucleolus;

  frameAsBall(b.root, R * 0.8);

  // Motion: the organelles drift a little, vesicles bud off the Golgi, and the cell rocks with the camera.
  const homes = [...mitochondria, ...lysosomes].map((m) => m.position.clone());
  let time = 0;
  b.every((dt) => {
    time += dt;
    [...mitochondria, ...lysosomes].forEach((m, i) => {
      m.position.copy(homes[i]!).add(new THREE.Vector3(Math.sin(time * 0.7 + i) * 0.03, Math.sin(time * 0.9 + i * 2) * 0.03, 0));
    });
    for (const v of vesicles) {
      const u = (time * 0.18 + v.phase) % 1;
      v.mesh.position.copy(v.from).lerp(v.to, u);
      v.mesh.scale.setScalar(Math.min(1, u * 5, (1 - u) * 5) * 0.9 + 0.1);
    }
    turn.rotation.y = 0.26 * Math.sin(time * 0.22);
  });
  return b.done();
}

export const animalCell: PrefabDef = { id: 'animal-cell', parts: PARTS, steps: [], build };
