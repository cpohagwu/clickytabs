/**
 * The Sun and the eight planets on their orbits (sizes and distances compressed so all of it fits; orbital speeds
 * follow Kepler's third law, so inner planets lap the outer ones). Tilted toward the viewer.
 */
import * as THREE from 'three';

import { surface } from '../materials';
import { bandColors, ModelBuilder } from '../model';
import type { PrefabDef } from './index';

interface Planet {
  name: string;
  orbit: number;
  radius: number;
  color: number;
  bands?: number[];
  ring?: boolean;
}

const PLANETS: Planet[] = [
  { name: 'mercury', orbit: 1.75, radius: 0.2, color: 0x8e8984 },
  { name: 'venus', orbit: 2.4, radius: 0.3, color: 0xdba65a },
  { name: 'earth', orbit: 3.05, radius: 0.32, color: 0x2f6fd6, bands: [0xf2f7ff, 0x2f6fd6, 0x2e9b4f, 0x2f6fd6, 0x2e9b4f, 0xf2f7ff] },
  { name: 'mars', orbit: 3.65, radius: 0.24, color: 0xc0441f },
  { name: 'jupiter', orbit: 5.05, radius: 0.74, color: 0xc99a6b,
    bands: [0xb78a62, 0xe6c9a2, 0xa0673f, 0xf0dcbc, 0x9c5f38, 0xe6c9a2, 0xb78a62] },
  { name: 'saturn', orbit: 6.05, radius: 0.6, color: 0xd9b874, bands: [0xc9a462, 0xead29a, 0xbf9450, 0xead29a], ring: true },
  { name: 'uranus', orbit: 6.85, radius: 0.42, color: 0x6fcfdc },
  { name: 'neptune', orbit: 7.5, radius: 0.4, color: 0x3358d8 },
];

function build() {
  const b = new ModelBuilder();
  const system = b.group(null, { rotate: [30, 0, 0] });

  const sun = b.mesh('sun', new THREE.SphereGeometry(1.0, 48, 32),
    surface(0xff9a1a, { emissive: 0xff6a00, emissiveIntensity: 0.75, roughness: 0.8 }), { parent: system });
  const corona = b.mesh(null, new THREE.SphereGeometry(1.22, 32, 24),
    surface(0xffb347, { emissive: 0xff8a00, emissiveIntensity: 1.2, opacity: 0.18 }), { parent: system });
  corona.userData.kitDecor = true;

  const orbitMaterial = (): THREE.LineBasicMaterial =>
    new THREE.LineBasicMaterial({ color: 0x9fb3d9, transparent: true, opacity: 0.35 });
  const movers: { pivot: THREE.Group; speed: number; spin: THREE.Object3D }[] = [];
  PLANETS.forEach((planet, i) => {
    const ring = new THREE.EllipseCurve(0, 0, planet.orbit, planet.orbit, 0, Math.PI * 2, false, 0).getPoints(128);
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(ring), orbitMaterial());
    line.rotation.x = Math.PI / 2;
    system.add(line);

    const pivot = b.group(null, { parent: system, rotate: [0, (i * 137.5) % 360, 0] });
    const geometry = new THREE.SphereGeometry(planet.radius, 40, 28);
    const look = planet.bands
      ? surface(0xffffff, { vertexColors: true, roughness: 0.7 })
      : surface(planet.color, { roughness: 0.75 });
    if (planet.bands) {
      const bands = planet.bands;
      bandColors(geometry, (y) => bands[Math.min(bands.length - 1, Math.floor(y * bands.length))]!);
    }
    const body = b.mesh(planet.name, geometry, look, { parent: pivot, at: [planet.orbit, 0, 0], rotate: [0, 0, planet.ring ? 18 : 6] });
    if (planet.ring) {
      const rings = new THREE.RingGeometry(planet.radius * 1.35, planet.radius * 2.3, 64);
      const position = rings.attributes.position as THREE.BufferAttribute;
      bandColors(rings, () => 0xffffff);
      const colors = rings.attributes.color as THREE.BufferAttribute;
      for (let v = 0; v < position.count; v += 1) {   // banded by radius: bright inner rings, a gap, a fainter outer one
        const r = Math.hypot(position.getX(v), position.getY(v)) / planet.radius;
        const shade = r < 1.75 ? 0.95 : r < 1.85 ? 0.35 : 0.75;
        colors.setXYZ(v, shade * 0.93, shade * 0.85, shade * 0.66);
      }
      b.mesh(planet.name, rings, surface(0xffffff, { vertexColors: true, opacity: 0.85, roughness: 0.9, side: THREE.DoubleSide }),
        { parent: body, rotate: [-90, 0, 0] });
    }
    movers.push({ pivot, speed: 0.9 / planet.orbit ** 1.5, spin: body });
  });

  // Asteroid belt between Mars and Jupiter: a scatter of points (deterministic, so every view is the same).
  const count = 900;
  const positions = new Float32Array(count * 3);
  let seed = 7;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < count; i += 1) {
    const angle = random() * Math.PI * 2;
    const r = 4.1 + random() * 0.5;
    positions.set([Math.cos(angle) * r, (random() - 0.5) * 0.12, Math.sin(angle) * r], i * 3);
  }
  const beltGeometry = new THREE.BufferGeometry();
  beltGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const belt = new THREE.Points(beltGeometry, new THREE.PointsMaterial({ color: 0x9d8f7a, size: 0.06, sizeAttenuation: true }));
  system.add(belt);
  // The belt's points can't be lit up; a faint band (its named part) can.
  b.mesh('asteroid-belt', new THREE.RingGeometry(4.05, 4.65, 96), surface(0xb9ad9a, { opacity: 0.12, side: THREE.DoubleSide }),
    { parent: system, rotate: [-90, 0, 0] });
  b.anchorAt('asteroid-belt', b.group(null, { parent: system, at: [4.35, 0, 0] }));

  b.every((dt, t) => {
    for (const mover of movers) {
      mover.pivot.rotation.y += mover.speed * dt;
      mover.spin.rotation.y += dt * 1.2;
    }
    belt.rotation.y += dt * 0.05;
    sun.rotation.y += dt * 0.1;
    corona.scale.setScalar(1 + 0.03 * Math.sin(t * 2));
  });
  return b.done();
}

export const solarSystem: PrefabDef = {
  id: 'solar-system',
  parts: ['sun', 'mercury', 'venus', 'earth', 'mars', 'asteroid-belt', 'jupiter', 'saturn', 'uranus', 'neptune'],
  steps: [],
  build,
};
