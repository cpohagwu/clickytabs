/**
 * A simple DC motor on a board: a copper coil on a shaft spins between two curved magnets (red N, blue S). The split-
 * ring commutator turns with it under two carbon brushes, which a battery feeds through red and black wires. Yellow
 * dots show the current; in the coil it reverses every half turn, which is the commutator's job.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { material, surface } from '../materials';
import { ModelBuilder, smooth } from '../model';
import { curveThrough } from '../shapes';
import type { PrefabDef } from './index';

const PARTS = ['magnets', 'coil', 'commutator', 'brushes', 'shaft', 'battery'] as const;

const TAU = Math.PI * 2;
const FACE = -0.3;                         // yaw of the three-quarter view (commutator end toward the viewer)
const TILT = 27;                           // degrees, top toward the viewer, so the coil shows between the magnets
const SPIN = 1.5;                          // rad/s
const COIL_W = 0.82;                       // half width of the coil
const COIL_L = 1.15;                       // half length of the coil, along the shaft (z)
const COMM_Z = 1.9;
const BASE_Y = -1.95;

/** The model starts square (a tight camera fit), swings into its three-quarter view, then turns with the camera. */
function yaw(time: number): number {
  return FACE * smooth(time / 1.1) + 0.22 * Math.sin(time * 0.25);
}

/** An annular sector (angles in radians, in the xy plane) extruded along z and centered on z = 0. */
function arcBlock(inner: number, outer: number, start: number, end: number, depth: number, bevel = 0.03): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, outer, start, end, false);
  shape.absarc(0, 0, inner, end, start, true);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel,
    bevelSegments: 2, curveSegments: 28 });
  geometry.translate(0, 0, -depth / 2);
  return geometry;
}

function build() {
  const b = new ModelBuilder();
  const turn = b.group(null);
  const model = b.group(null, { parent: turn, rotate: [TILT, 0, 0], at: [0, 0.15, -0.35] });

  // --- Board and stands (structure).
  b.mesh(null, new THREE.BoxGeometry(4.6, 0.2, 5.4), surface(0xb98a5a, { roughness: 0.7 }), { parent: model, at: [0, BASE_Y - 0.1, 0.55] });
  // One bearing stand behind the coil (a front one would hide the commutator).
  b.mesh(null, new THREE.BoxGeometry(0.42, -BASE_Y, 0.16), surface(0x8e97a6, { metalness: 0.5, roughness: 0.4 }),
    { parent: model, at: [0, BASE_Y / 2 - 0.05, -1.75] });
  b.mesh(null, new THREE.TorusGeometry(0.13, 0.05, 10, 24), surface(0x8e97a6, { metalness: 0.5, roughness: 0.4 }),
    { parent: model, at: [0, 0, -1.75] });
  for (const side of [-1, 1]) {                       // blocks the magnets sit on
    b.mesh(null, new THREE.BoxGeometry(0.5, 0.75, 2.2), surface(0x8e97a6, { metalness: 0.5, roughness: 0.4 }),
      { parent: model, at: [side * 1.55, BASE_Y + 0.37, 0] });
  }

  // --- Magnets: curved poles facing each other, N (red) on the left, S (blue) on the right, letters on the front.
  const SPAN = 0.8;
  const magnet = (side: -1 | 1, color: number): void => {
    const center = side < 0 ? Math.PI : 0;
    b.mesh('magnets', arcBlock(1.2, 1.78, center - SPAN, center + SPAN, 2.6), surface(color, { roughness: 0.38, metalness: 0.1 }),
      { parent: model });
  };
  magnet(-1, 0xe0413a);
  magnet(1, 0x2f6fe0);
  const letterLook = (): THREE.MeshStandardMaterial => surface(0xffffff, { roughness: 0.4 });
  const front = 1.3 + 0.05;
  const bar = (w: number, h: number): THREE.BoxGeometry => new THREE.BoxGeometry(w, h, 0.06);
  const nGroup = b.group(null, { parent: model, at: [-1.49, 0, front] });
  b.mesh('magnets', bar(0.08, 0.52), letterLook(), { parent: nGroup, at: [-0.15, 0, 0] });
  b.mesh('magnets', bar(0.08, 0.52), letterLook(), { parent: nGroup, at: [0.15, 0, 0] });
  b.mesh('magnets', bar(0.08, 0.6), letterLook(), { parent: nGroup, rotate: [0, 0, 30] });
  const sCurve = curveThrough([[0.15, 0.2], [0.05, 0.25], [-0.12, 0.2], [-0.13, 0.06], [0, 0], [0.13, -0.06], [0.12, -0.2],
    [-0.05, -0.25], [-0.15, -0.2]].map(([x, y]) => [x!, y!, 0] as const));
  b.mesh('magnets', new THREE.TubeGeometry(sCurve, 40, 0.04, 8, false), letterLook(), { parent: model, at: [1.49, 0, front] });
  b.anchorAt('magnets', b.group(null, { parent: model, at: [-1.62, 0.95, 0.9] }));

  // --- The rotor: shaft, coil and commutator turn together about z.
  const rotor = b.group(null, { parent: model });
  b.mesh('shaft', new THREE.CylinderGeometry(0.07, 0.07, 4.3, 16), material('steel'), { parent: rotor, at: [0, 0, 0.15], rotate: [90, 0, 0] });
  b.anchorAt('shaft', b.group(null, { parent: model, at: [0, 0.05, -1.45] }));

  const copper = (): THREE.MeshStandardMaterial => surface(0xd9773a, { metalness: 0.75, roughness: 0.3 });
  const coilPath = (offset: number): THREE.CatmullRomCurve3 => {
    const w = COIL_W + offset;
    const l = COIL_L + offset;
    const c = 0.14;
    const points: THREE.Vector3[] = [];
    const corner = (cx: number, cz: number, a0: number): void => {
      for (let i = 0; i <= 4; i += 1) {
        const a = a0 + (i / 4) * (Math.PI / 2);
        points.push(new THREE.Vector3(cx + Math.cos(a) * c, 0, cz + Math.sin(a) * c));
      }
    };
    corner(w - c, l - c, 0);
    corner(-w + c, l - c, Math.PI / 2);
    corner(-w + c, -l + c, Math.PI);
    corner(w - c, -l + c, 1.5 * Math.PI);
    return new THREE.CatmullRomCurve3(points, true, 'centripetal');
  };
  const turns: THREE.BufferGeometry[] = [];
  for (const [dy, dw] of [[-0.075, 0], [0, 0.02], [0.075, 0], [0, -0.06]] as const) {
    const g = new THREE.TubeGeometry(coilPath(dw), 160, 0.042, 8, true);
    g.translate(0, dy, 0);
    turns.push(g);
  }
  b.mesh('coil', mergeGeometries(turns), copper(), { parent: rotor });
  // Leads from the coil's front corners to the two commutator halves.
  for (const side of [-1, 1]) {
    const lead = curveThrough([[side * (COIL_W - 0.1), 0, COIL_L], [side * 0.3, 0, COIL_L + 0.25], [side * 0.22, 0, COMM_Z - 0.3],
      [side * 0.22, 0, COMM_Z - 0.12]]);
    b.mesh('coil', new THREE.TubeGeometry(lead, 24, 0.03, 8, false), copper(), { parent: rotor });
  }
  b.anchorAt('coil', b.group(null, { parent: rotor, at: [COIL_W, 0, 0.2] }));

  // Commutator: two copper half rings with insulating gaps, on a dark core.
  const gap = 0.16;
  for (const center of [0, Math.PI]) {
    b.mesh('commutator', arcBlock(0.16, 0.26, center - Math.PI / 2 + gap, center + Math.PI / 2 - gap, 0.38, 0.015),
      surface(0xe0a24a, { metalness: 0.8, roughness: 0.28 }), { parent: rotor, at: [0, 0, COMM_Z] });
  }
  b.mesh('commutator', new THREE.CylinderGeometry(0.17, 0.17, 0.4, 24), surface(0x2c2f36, { roughness: 0.6 }),
    { parent: rotor, at: [0, 0, COMM_Z], rotate: [90, 0, 0] });

  // --- Brushes: carbon blocks pressed on the commutator from each side, on springy brass arms.
  for (const side of [-1, 1]) {
    b.mesh('brushes', new THREE.BoxGeometry(0.34, 0.2, 0.24), surface(0x3b3f48, { roughness: 0.85 }),
      { parent: model, at: [side * 0.43, 0, COMM_Z] });
    b.mesh(null, new THREE.BoxGeometry(0.06, 0.06, 0.3), material('brass'), { parent: model, at: [side * 0.64, 0, COMM_Z] });
    const arm = curveThrough([[side * 0.66, 0, COMM_Z], [side * 0.82, -0.25, COMM_Z], [side * 0.86, -1.0, COMM_Z],
      [side * 0.86, BASE_Y + 0.02, COMM_Z]]);
    b.mesh(null, new THREE.TubeGeometry(arm, 24, 0.035, 8, false), material('brass'), { parent: model });
  }
  b.anchorAt('brushes', b.group(null, { parent: model, at: [0.52, 0.06, COMM_Z] }));

  // --- Battery, lying on the board in front, + end on the right.
  const battery = b.group(null, { parent: model, at: [0, BASE_Y + 0.36, 3.15], rotate: [0, 0, -90] });
  b.mesh('battery', new THREE.CylinderGeometry(0.34, 0.34, 1.25, 32), surface(0x2a2d34, { roughness: 0.45 }),
    { parent: battery, at: [0, -0.18, 0] });
  b.mesh('battery', new THREE.CylinderGeometry(0.345, 0.345, 0.45, 32), surface(0xd88a3a, { metalness: 0.5, roughness: 0.35 }),
    { parent: battery, at: [0, 0.62, 0] });
  b.mesh('battery', new THREE.CylinderGeometry(0.12, 0.12, 0.12, 20), material('steel'), { parent: battery, at: [0, 0.9, 0] });
  b.mesh('battery', new THREE.CylinderGeometry(0.3, 0.3, 0.04, 28), material('steel'), { parent: battery, at: [0, -0.82, 0] });
  const plus = b.group(null, { parent: battery, at: [0, 0.62, 0.35], rotate: [90, 0, 0] });
  b.mesh('battery', new THREE.BoxGeometry(0.2, 0.05, 0.02), letterLook(), { parent: plus });
  b.mesh('battery', new THREE.BoxGeometry(0.05, 0.2, 0.02), letterLook(), { parent: plus });

  // --- Wires: battery + (right end) to the right brush arm, battery - to the left one.
  const wireRed = curveThrough([[0.98, BASE_Y + 0.36, 3.15], [1.25, BASE_Y + 0.25, 3.0], [1.15, BASE_Y + 0.08, 2.4],
    [0.86, BASE_Y + 0.06, COMM_Z + 0.1]]);
  const wireBlack = curveThrough([[-0.86, BASE_Y + 0.36, 3.15], [-1.25, BASE_Y + 0.25, 3.0], [-1.15, BASE_Y + 0.08, 2.4],
    [-0.86, BASE_Y + 0.06, COMM_Z + 0.1]]);
  b.mesh(null, new THREE.TubeGeometry(wireRed, 40, 0.05, 8, false), surface(0xd8402f, { roughness: 0.4 }), { parent: model });
  b.mesh(null, new THREE.TubeGeometry(wireBlack, 40, 0.05, 8, false), surface(0x30343c, { roughness: 0.35 }), { parent: model });

  // --- Current: dots along the wires and arms (lab frame) and around the coil (reversing each half turn).
  const dotGeometry = new THREE.SphereGeometry(0.045, 8, 6);
  const dotLook = new THREE.MeshBasicMaterial({ color: 0xffe14a });
  const wirePath = new THREE.CurvePath<THREE.Vector3>();
  wirePath.add(wireRed);
  wirePath.add(curveThrough([[0.86, BASE_Y + 0.06, COMM_Z + 0.1], [0.86, -1.0, COMM_Z], [0.66, 0, COMM_Z]]));
  const returnPath = new THREE.CurvePath<THREE.Vector3>();
  returnPath.add(curveThrough([[-0.66, 0, COMM_Z], [-0.86, -1.0, COMM_Z], [-0.86, BASE_Y + 0.06, COMM_Z + 0.1]]));
  returnPath.add(new THREE.CatmullRomCurve3(wireBlack.points.slice().reverse()));
  const wireDots = new THREE.InstancedMesh(dotGeometry, dotLook, 20);
  const coilDots = new THREE.InstancedMesh(dotGeometry, dotLook.clone(), 14);
  for (const dots of [wireDots, coilDots]) {
    dots.userData.kitDecor = true;
    dots.frustumCulled = false;
  }
  model.add(wireDots);
  rotor.add(coilDots);
  const coilLoop = coilPath(0.0);
  const matrix = new THREE.Matrix4();
  const at = new THREE.Vector3();
  let flow = 0;
  let coilFlow = 0;
  const showCurrent = (dt: number): void => {
    flow = (flow + dt * 0.18) % 1;
    for (let i = 0; i < 20; i += 1) {
      const u = (flow + (i % 10) / 10) % 1;
      (i < 10 ? wirePath : returnPath).getPointAt(u, at);
      wireDots.setMatrixAt(i, matrix.makeTranslation(at.x, at.y, at.z));
    }
    // In the lab frame the current in the coil side under the N pole always runs the same way; in the coil it flips.
    const angle = rotor.rotation.z % TAU;
    const direction = Math.cos(angle) >= 0 ? 1 : -1;
    coilFlow = (coilFlow + direction * dt * 0.09 + 1) % 1;
    for (let i = 0; i < 14; i += 1) {
      coilLoop.getPointAt((coilFlow + i / 14) % 1, at);
      coilDots.setMatrixAt(i, matrix.makeTranslation(at.x, at.y + 0.13, at.z));
    }
    wireDots.instanceMatrix.needsUpdate = true;
    coilDots.instanceMatrix.needsUpdate = true;
  };
  showCurrent(0);

  let time = 0;
  b.every((dt) => {
    time += dt;
    rotor.rotation.z += SPIN * dt;
    turn.rotation.y = yaw(time);
    showCurrent(dt);
  });
  return b.done();
}

export const electricMotor: PrefabDef = { id: 'electric-motor', parts: PARTS, steps: [], build };
