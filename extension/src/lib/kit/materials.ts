/**
 * The kit's materials and lighting. Named presets are what builds may ask for (the backend checks the name); prefabs
 * can also use `surface()` for their own colors. Every call returns a new material: parts are dimmed and lit up one
 * by one, so no two parts may share one.
 */
import * as THREE from 'three';

import { MATERIALS, type MaterialName } from './catalog.gen';

export interface SurfaceOptions {
  metalness?: number;
  roughness?: number;
  emissive?: number;
  emissiveIntensity?: number;
  opacity?: number;
  side?: THREE.Side;
  vertexColors?: boolean;
  flatShading?: boolean;
}

interface Preset extends SurfaceOptions {
  color: number;
}

const PRESETS: Record<MaterialName, Preset> = {
  steel: { color: 0xc3cad4, metalness: 0.9, roughness: 0.32 },
  'dark-steel': { color: 0x59606c, metalness: 0.85, roughness: 0.42 },
  copper: { color: 0xd0804a, metalness: 0.95, roughness: 0.35 },
  brass: { color: 0xd4b05a, metalness: 0.95, roughness: 0.3 },
  glass: { color: 0x7fb8e8, metalness: 0.1, roughness: 0.08, opacity: 0.34 },
  rubber: { color: 0x26282d, metalness: 0, roughness: 0.92 },
  'plastic-red': { color: 0xe0483d, metalness: 0, roughness: 0.42 },
  'plastic-blue': { color: 0x3f7fe6, metalness: 0, roughness: 0.42 },
  'plastic-green': { color: 0x3cbf6e, metalness: 0, roughness: 0.42 },
  'plastic-yellow': { color: 0xf5c533, metalness: 0, roughness: 0.42 },
  'plastic-white': { color: 0xf1f3f7, metalness: 0, roughness: 0.5 },
  'plastic-black': { color: 0x2b2e35, metalness: 0, roughness: 0.5 },
  // Glows are translucent and saturated: a halo shows what it surrounds, and a deep color with a modest glow stays
  // orange or blue on a light page (a bright, pale one washes out to cream).
  'glow-blue': { color: 0x1f7fff, metalness: 0, roughness: 0.4, emissive: 0x0a5cff, emissiveIntensity: 0.55, opacity: 0.85 },
  'glow-orange': { color: 0xff5a14, metalness: 0, roughness: 0.4, emissive: 0xff3c00, emissiveIntensity: 0.6, opacity: 0.88 },
  water: { color: 0x4aaaf0, metalness: 0, roughness: 0.08, opacity: 0.62 },
  leaf: { color: 0x4cae52, metalness: 0, roughness: 0.7 },
};

export function isMaterialName(value: unknown): value is MaterialName {
  return typeof value === 'string' && (MATERIALS as readonly string[]).includes(value);
}

/** A material of the given color. Translucent ones never write depth, so what is behind them still shows. */
export function surface(color: number, options: SurfaceOptions = {}): THREE.MeshStandardMaterial {
  const translucent = options.opacity !== undefined && options.opacity < 1;
  const material = new THREE.MeshStandardMaterial({
    color,
    metalness: options.metalness ?? 0,
    roughness: options.roughness ?? 0.5,
    emissive: options.emissive ?? 0x000000,
    emissiveIntensity: options.emissiveIntensity ?? 1,
    transparent: translucent,
    opacity: options.opacity ?? 1,
    depthWrite: !translucent,
    side: options.side ?? (translucent ? THREE.DoubleSide : THREE.FrontSide),
    vertexColors: options.vertexColors ?? false,
    flatShading: options.flatShading ?? false,
  });
  material.userData.baseOpacity = material.opacity;
  material.userData.baseEmissive = material.emissive.getHex();
  material.userData.baseEmissiveIntensity = material.emissiveIntensity;
  return material;
}

/** A named preset (an unknown name gets steel). */
export function material(name: string, overrides: SurfaceOptions = {}): THREE.MeshStandardMaterial {
  const preset = isMaterialName(name) ? PRESETS[name] : PRESETS.steel;
  const { color, ...options } = preset;
  return surface(color, { ...options, ...overrides });
}

/** One light rig for every model: a soft sky/ground fill, a warm key light and a cool rim from behind. */
export function addLights(scene: THREE.Scene): void {
  scene.add(new THREE.HemisphereLight(0xf0f4ff, 0x2a2f45, 1.1));
  const key = new THREE.DirectionalLight(0xfff4e6, 2.2);
  key.position.set(5, 8, 7);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xa9c2ff, 1.4);
  rim.position.set(-7, 3, -6);
  scene.add(rim);
}
