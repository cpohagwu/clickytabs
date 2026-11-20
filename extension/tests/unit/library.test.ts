/**
 * The ready-made model library (backend/src/clicky/kit/library/): every model assembles in the kit with all its parts,
 * has a sensible size, lights up its named parts, and its show op passes the kit's checks.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';

import { BuildAssembly, Spotlight } from '@/lib/kit/assemble';
import { parseKitOp } from '@/lib/kit/types';
import type { PartSpec } from '@/lib/protocol.gen';

const folder = fileURLToPath(new URL('../../../backend/src/clicky/kit/library/', import.meta.url));

interface LibraryFile {
  id: string;
  title: string;
  parts: (PartSpec & { aliases?: string[] })[];
}

const models: LibraryFile[] = readdirSync(folder)
  .filter((file) => file.endsWith('.json'))
  .map((file) => JSON.parse(readFileSync(folder + file, 'utf8')) as LibraryFile);

describe('library models', () => {
  it('exist', () => {
    expect(models.length).toBeGreaterThanOrEqual(3);
  });

  for (const model of models) {
    it(`${model.id} assembles every part, has a sensible size and lights up its named parts`, () => {
      const parts = model.parts.map(({ aliases: _aliases, ...part }) => part as PartSpec);
      const op = parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: model.id, parts });
      expect(op, `${model.id}: show op`).not.toBeNull();
      const build = new BuildAssembly();
      for (const part of parts) expect(build.add(part), `${model.id}: part ${part.name}`).toBe(true);
      const size = new THREE.Box3().setFromObject(build.model.root).getSize(new THREE.Vector3());
      const largest = Math.max(size.x, size.y, size.z);
      expect(largest, `${model.id} size`).toBeGreaterThan(2);
      expect(largest, `${model.id} size`).toBeLessThan(24);
      const spotlight = new Spotlight(build.model);
      for (const part of parts.filter((p) => p.label)) {
        expect(spotlight.focus(part.name, part.label!, 0), `${model.id}: focus ${part.name}`).toBe(true);
      }
      for (let frame = 0; frame < 30; frame += 1) {
        build.model.update(1 / 30, frame / 30);
        spotlight.update(1 / 30, frame / 30);
      }
    });
  }
});

describe('the show op', () => {
  it('takes a library model with up to 40 well-formed parts', () => {
    const part = { name: 'a', shape: 'box' };
    expect(parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: 'x', parts: [part] })).not.toBeNull();
    expect(parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: 'x', parts: Array(41).fill(part) })).toBeNull();
    expect(parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: 'x', parts: [{ name: 'a' }] })).toBeNull();
    expect(parseKitOp({ op: 'show', modelId: 'abc-m1', prefab: 'x', parts: 'box' })).toBeNull();
  });
});
