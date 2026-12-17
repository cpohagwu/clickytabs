/**
 * A cutaway single-cylinder four-stroke engine. The crank turns continuously through the four strokes (720 degrees);
 * a <step> loops one stroke slowly. Slider-crank geometry keeps piston, rod and crank pin linked.
 */
import * as THREE from 'three';

import { material, surface } from '../materials';
import { ModelBuilder, smooth } from '../model';
import type { PrefabDef } from './index';

const STEPS = ['intake', 'compression', 'power', 'exhaust'] as const;
const CRANK_Y = -2.0;
const CRANK_R = 0.72;
const ROD_L = 2.3;
const BORE = 0.95;
const HEAD_Y = 1.95;             // underside of the cylinder head
const PISTON_H = 0.85;
const PIN_TO_TOP = 0.32;          // piston pin -> piston crown
const CYCLE_RAD_PER_S = Math.PI;  // 720 degrees in 4 s

function pistonPinY(theta: number): number {
  const s = CRANK_R * Math.sin(theta);
  return CRANK_Y + CRANK_R * Math.cos(theta) + Math.sqrt(ROD_L * ROD_L - s * s);
}

function build() {
  const b = new ModelBuilder();

  // Cylinder: a glass sleeve so the piston shows, and a see-through head with its ports.
  const sleeveBottom = -0.9;
  const sleeveHeight = HEAD_Y - sleeveBottom;
  b.mesh('cylinder', new THREE.CylinderGeometry(BORE + 0.08, BORE + 0.08, sleeveHeight, 48, 1, true),
    surface(0xcfe6ff, { opacity: 0.2, roughness: 0.05, side: THREE.DoubleSide }), { at: [0, sleeveBottom + sleeveHeight / 2, 0] });
  for (const y of [sleeveBottom, HEAD_Y]) {
    b.mesh('cylinder', new THREE.TorusGeometry(BORE + 0.08, 0.04, 8, 48), material('dark-steel'),
      { at: [0, y, 0], rotate: [90, 0, 0] });
  }
  const head = b.mesh('cylinder', new THREE.BoxGeometry(2.5, 0.75, 1.7), surface(0x8792a3, { opacity: 0.32, metalness: 0.3, roughness: 0.4 }),
    { at: [0, HEAD_Y + 0.375, 0] });
  b.anchorAt('cylinder', b.group(null, { at: [BORE + 0.1, 0.3, 0] }));
  void head;
  b.mesh(null, new THREE.CylinderGeometry(0.2, 0.24, 1.3, 20), surface(0x6fb6ff, { opacity: 0.45, roughness: 0.2 }),
    { at: [-1.0, HEAD_Y + 0.85, 0], rotate: [0, 0, 35] });
  b.mesh(null, new THREE.CylinderGeometry(0.2, 0.24, 1.3, 20), surface(0xb0684a, { opacity: 0.5, roughness: 0.3 }),
    { at: [1.0, HEAD_Y + 0.85, 0], rotate: [0, 0, -35] });

  // Gas in the chamber: its colour tells the stroke (not a named part, and the spotlight leaves it alone).
  const gasMaterial = surface(0x7fc7ff, { opacity: 0.35, roughness: 0.6, emissive: 0x000000 });
  const gas = b.mesh(null, new THREE.CylinderGeometry(BORE - 0.03, BORE - 0.03, 1, 40), gasMaterial);
  gas.userData.kitDecor = true;

  // Piston with rings.
  const piston = b.group('piston');
  b.mesh('piston', new THREE.CylinderGeometry(BORE - 0.04, BORE - 0.04, PISTON_H, 40), material('steel'),
    { parent: piston, at: [0, PIN_TO_TOP - PISTON_H / 2, 0] });
  for (const y of [0.18, 0.06]) {
    b.mesh('piston', new THREE.TorusGeometry(BORE - 0.035, 0.022, 6, 40), material('dark-steel'),
      { parent: piston, at: [0, y, 0], rotate: [90, 0, 0] });
  }
  b.mesh('piston', new THREE.CylinderGeometry(0.12, 0.12, 1.2, 16), material('dark-steel'),
    { parent: piston, rotate: [90, 0, 0] });

  // Crankshaft along z: journals, two webs with counterweights, and the crank pin.
  const crank = b.group('crankshaft', { at: [0, CRANK_Y, 0] });
  b.mesh('crankshaft', new THREE.CylinderGeometry(0.2, 0.2, 2.8, 24), material('steel'), { parent: crank, rotate: [90, 0, 0] });
  for (const z of [-0.32, 0.32]) {
    b.mesh('crankshaft', new THREE.BoxGeometry(0.5, CRANK_R + 0.25, 0.16), material('steel'),
      { parent: crank, at: [0, (CRANK_R + 0.25) / 2 - 0.12, z] });
    b.mesh('crankshaft', new THREE.CylinderGeometry(0.75, 0.75, 0.16, 32, 1, false, Math.PI / 2, Math.PI), material('dark-steel'),
      { parent: crank, at: [0, -0.05, z], rotate: [90, 0, 0] });
  }
  b.mesh('crankshaft', new THREE.CylinderGeometry(0.17, 0.17, 0.8, 20), material('brass'),
    { parent: crank, at: [0, CRANK_R, 0], rotate: [90, 0, 0] });

  // Connecting rod: its local +y points from the crank pin to the piston pin.
  const rod = b.group('connecting-rod');
  b.mesh('connecting-rod', new THREE.BoxGeometry(0.2, ROD_L, 0.14), material('steel', { roughness: 0.25 }),
    { parent: rod, at: [0, ROD_L / 2, 0] });
  b.mesh('connecting-rod', new THREE.CylinderGeometry(0.27, 0.27, 0.18, 24), material('steel'), { parent: rod, rotate: [90, 0, 0] });
  b.mesh('connecting-rod', new THREE.CylinderGeometry(0.18, 0.18, 0.18, 20), material('steel'),
    { parent: rod, at: [0, ROD_L, 0], rotate: [90, 0, 0] });

  // Valves: stem + head, opening downward into the chamber.
  const valve = (part: string, x: number, tint: number): THREE.Group => {
    const group = b.group(part, { at: [x, HEAD_Y, 0] });
    b.mesh(part, new THREE.CylinderGeometry(0.045, 0.045, 1.3, 12), material('steel'), { parent: group, at: [0, 0.68, 0] });
    b.mesh(part, new THREE.CylinderGeometry(0.3, 0.14, 0.09, 28), surface(tint, { metalness: 0.7, roughness: 0.35 }),
      { parent: group, at: [0, 0.03, 0] });
    b.mesh(part, new THREE.CylinderGeometry(0.11, 0.11, 0.16, 12), material('dark-steel'), { parent: group, at: [0, 1.32, 0] });
    return group;
  };
  const intake = valve('intake-valve', -0.48, 0x6aa8ff);
  const exhaust = valve('exhaust-valve', 0.48, 0xd07a52);

  // Spark plug with a spark at its tip.
  const plug = b.group('spark-plug', { at: [0, HEAD_Y, 0] });
  b.mesh('spark-plug', new THREE.CylinderGeometry(0.11, 0.11, 0.7, 16), material('plastic-white'), { parent: plug, at: [0, 0.95, 0] });
  b.mesh('spark-plug', new THREE.CylinderGeometry(0.17, 0.17, 0.2, 6), material('steel'), { parent: plug, at: [0, 0.5, 0] });
  b.mesh('spark-plug', new THREE.CylinderGeometry(0.05, 0.05, 0.42, 10), material('steel'), { parent: plug, at: [0, 0.2, 0] });
  const spark = b.mesh(null, new THREE.SphereGeometry(0.22, 16, 12), material('glow-orange'), { parent: plug, at: [0, -0.02, 0] });
  spark.userData.kitDecor = true;

  // Motion: theta runs 0..4pi; each stroke is half a turn of the crank.
  let theta = 0;
  let held: number | null = null;          // a stroke index while a <step> loops it
  const gasColor = new THREE.Color();
  const update = (dt: number): void => {
    if (held === null) theta = (theta + CYCLE_RAD_PER_S * dt) % (Math.PI * 4);
    else {
      const start = held * Math.PI;
      theta += CYCLE_RAD_PER_S * 0.35 * dt;
      if (theta < start || theta >= start + Math.PI) theta = start;
    }
    const pinY = pistonPinY(theta);
    piston.position.set(0, pinY, 0);
    crank.rotation.z = -theta;
    const crankPin = new THREE.Vector3(CRANK_R * Math.sin(theta), CRANK_Y + CRANK_R * Math.cos(theta), 0);
    rod.position.copy(crankPin);
    rod.rotation.z = -Math.atan2(0 - crankPin.x, pinY - crankPin.y);

    const stroke = Math.floor(theta / Math.PI) % 4;
    const within = (theta % Math.PI) / Math.PI;
    const lift = (open: boolean): number => (open ? Math.sin(within * Math.PI) * 0.34 : 0);
    intake.position.y = HEAD_Y - lift(stroke === 0);
    exhaust.position.y = HEAD_Y - lift(stroke === 3);

    const crown = pinY + PIN_TO_TOP;
    gas.scale.y = Math.max(HEAD_Y - crown, 0.02);
    gas.position.y = crown + gas.scale.y / 2;
    const fire = stroke === 2 ? 1 - smooth(within * 1.6) : 0;
    const colors = [0x7fc7ff, 0x8f9dff, 0xffa24a, 0x8a8f99];
    gasColor.setHex(colors[stroke]!);
    gasMaterial.color.copy(gasColor);
    gasMaterial.emissive.setHex(stroke === 2 ? 0xff6a00 : 0x000000);
    gasMaterial.emissiveIntensity = 1.6 * fire;
    gasMaterial.opacity = [0.3, 0.42 + 0.2 * within, 0.55, 0.35][stroke]!;
    spark.visible = stroke === 2 && within < 0.12;
    spark.scale.setScalar(0.6 + Math.random() * 0.6);
  };
  b.every((dt) => update(dt));
  b.stages(STEPS, (name) => {
    held = STEPS.indexOf(name as (typeof STEPS)[number]);
    theta = held * Math.PI;
  });
  update(0);
  return b.done();
}

export const fourStrokeEngine: PrefabDef = {
  id: 'four-stroke-engine',
  parts: ['cylinder', 'piston', 'connecting-rod', 'crankshaft', 'intake-valve', 'exhaust-valve', 'spark-plug'],
  steps: STEPS,
  build,
};
