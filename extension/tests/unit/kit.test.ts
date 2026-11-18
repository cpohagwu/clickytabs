import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

import { BuildAssembly, Spotlight } from '@/lib/kit/assemble';
import { PREFABS } from '@/lib/kit/catalog.gen';
import { chipPosition } from '@/lib/kit/labels';
import { PREFAB_DEFS, prefabDef } from '@/lib/kit/prefabs';
import { shapeGeometry } from '@/lib/kit/shapes';
import { parseKitOp, parseKitReply } from '@/lib/kit/types';

describe('kit prefabs', () => {
  it('cover the catalog exactly: ids, part names and steps', () => {
    expect(Object.keys(PREFAB_DEFS).sort()).toEqual(PREFABS.map((p) => p.id).sort());
    for (const entry of PREFABS) {
      const def = prefabDef(entry.id)!;
      expect(def.parts, entry.id).toEqual(entry.parts.map((p) => p.name));
      expect(def.steps, entry.id).toEqual(entry.steps);
    }
  });

  for (const entry of PREFABS) {
    it(`${entry.id} builds, lights up every part, animates and takes every step`, () => {
      const model = prefabDef(entry.id)!.build();
      for (const part of entry.parts) {
        const objects = model.parts.get(part.name) ?? [];
        let meshes = 0;
        for (const object of objects) object.traverse((o) => ((o as THREE.Mesh).isMesh ? (meshes += 1) : undefined));
        expect(meshes, `${entry.id}: part ${part.name} has no mesh`).toBeGreaterThan(0);
        expect(model.anchor(part.name, new THREE.Vector3()), `${entry.id}: ${part.name} anchor`).not.toBeNull();
      }
      let meshes = 0;
      model.root.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh || mesh.userData.kitDecor) return;
        meshes += 1;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of materials) {
          expect((m as THREE.MeshStandardMaterial).isMeshStandardMaterial, `${entry.id}: ${mesh.name} material`).toBe(true);
        }
      });
      expect(meshes).toBeLessThan(1500);
      const spotlight = new Spotlight(model);
      for (let frame = 0; frame < 180; frame += 1) {
        if (frame === 30) spotlight.focus(entry.parts[0]!.name, entry.parts[0]!.label, frame / 60);
        model.update(1 / 60, frame / 60);
        spotlight.update(1 / 60, frame / 60);
      }
      for (const step of entry.steps) expect(model.setStep(step)).toBe(true);
      expect(model.setStep('no-such-step')).toBe(false);
      const box = new THREE.Box3().setFromObject(model.root);
      const size = box.getSize(new THREE.Vector3());
      expect(Math.max(size.x, size.y, size.z), `${entry.id} size`).toBeGreaterThan(2);
      expect(Math.max(size.x, size.y, size.z), `${entry.id} size`).toBeLessThan(24);
    });
  }
});

describe('kit builds', () => {
  it('assemble parts by name, skipping bad shapes and duplicates, and parent children', () => {
    const build = new BuildAssembly();
    expect(build.add({ name: 'base', shape: 'box', size: [3, 0.4, 2], at: [0, -1, 0], material: 'dark-steel' })).toBe(true);
    expect(build.add({ name: 'base', shape: 'sphere', size: [1] })).toBe(false);
    expect(build.add({ name: 'pot', shape: 'teapot' as never, size: [1] })).toBe(false);
    expect(build.add({ name: 'lamp', shape: 'sphere', size: [0.5], at: [0, 1, 0], parent: 'base',
      motion: { type: 'pulse', axis: 'y', speed: 1, amount: 0.5 } })).toBe(true);
    expect(build.names).toEqual(['base', 'lamp']);
    expect([...build.labels]).toEqual([]);                    // neither part was labelled
    expect(build.add({ name: 'shade', shape: 'cone', size: [1, 1], label: 'Shade' })).toBe(true);
    const spot = new Spotlight(build.model);
    expect(spot.label('shade', 'Shade')).toBe(true);           // a finished build labels its parts, unlit
    expect(spot.label('shade', 'Shade')).toBe(false);
    expect(spot.focusedPart).toBeNull();
    expect(spot.labels).toEqual([{ name: 'shade', n: 1, text: 'Shade' }]);
    expect(build.model.parts.get('lamp')![0]!.parent).toBe(build.model.parts.get('base')![0]);
    for (let i = 0; i < 10; i += 1) build.model.update(0.1, i * 0.1);
  });

  it('make every shape, with round shapes standing on the y axis', () => {
    const shapes = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'ring', 'disc', 'capsule', 'gear', 'blades', 'helix',
      'arrow'] as const;
    for (const shape of shapes) {
      const geometry = shapeGeometry({ shape, size: [1, 0.3, 12] });
      geometry.computeBoundingBox();
      expect(geometry.boundingBox!.isEmpty(), shape).toBe(false);
    }
    const disc = shapeGeometry({ shape: 'disc', size: [1] });
    disc.computeBoundingBox();
    expect(disc.boundingBox!.getSize(new THREE.Vector3()).y).toBeLessThan(0.01);   // lies flat
    const tube = shapeGeometry({ shape: 'tube', size: [0.1], points: [[0, 0, 0], [1, 1, 0], [2, 0, 0]] });
    expect(tube.attributes.position!.count).toBeGreaterThan(0);
  });
});

describe('kit messages and labels', () => {
  it('accept only well-formed ops and replies', () => {
    expect(parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: 'atom' })).toEqual({ op: 'show', modelId: 'abc-m1', prefab: 'atom' });
    expect(parseKitOp({ op: 'show', modelId: 'bad id!', prefab: 'atom' })).toBeNull();
    expect(parseKitOp({ op: 'eval', code: 'x' })).toBeNull();
    expect(parseKitOp({ op: 'labels', modelId: 'abc-m1' })).toEqual({ op: 'labels', modelId: 'abc-m1' });
    expect(parseKitReply({ type: 'kit.ready', modelId: 'abc-m1', parts: ['sun'] })).not.toBeNull();
    expect(parseKitReply({ type: 'kit.ready', modelId: 'abc-m1', parts: [42] })).toBeNull();
  });

  it('push a chip away from the model center and keep it in the frame', () => {
    const frame = { width: 400, height: 300 };
    const right = chipPosition({ x: 300, y: 150 }, 200, 150, { w: 80, h: 20 }, frame);
    expect(right.side).toBe('right');
    expect(right.left).toBeGreaterThan(300);
    const left = chipPosition({ x: 100, y: 150 }, 200, 150, { w: 80, h: 20 }, frame);
    expect(left.side).toBe('left');
    expect(left.left + 80).toBeLessThan(100);
    const edge = chipPosition({ x: 395, y: 5 }, 200, 150, { w: 80, h: 20 }, frame);
    expect(edge.left).toBeLessThanOrEqual(400 - 80 - 6);
    expect(edge.top).toBeGreaterThanOrEqual(6);
  });
});
