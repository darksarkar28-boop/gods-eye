import test from 'node:test';
import assert from 'node:assert/strict';
import { partitionEntry, splitGeoid } from './browserChunks.js';
import { readFileSync } from 'node:fs';

test('static chunk groups preserve cycles, dependency order and lazy imports', () => {
  const graph = {
    app: ['a', 'b', 'external'],
    a: ['b'],
    b: ['a', 'base'],
    base: [],
    lazy: [],
  };
  const groups = partitionEntry(
    'app',
    (key) => ({
      code: 'hello',
      importedIds: graph[key],
      isExternal: key === 'external',
      dynamicallyImportedIds: ['lazy'],
    }),
    7,
  );
  assert.equal(groups.size, 4);
  assert.equal(groups.get('a'), groups.get('b'));
  assert.equal(groups.get('base'), 'app-0');
  assert.equal(groups.get('app'), 'app-2');
  assert.equal(groups.has('lazy'), false);
});
test('split grid restores exactly the base64 bytes shipped by egm96', () => {
  const id = 'node_modules/egm96-universal/dist/egm96-universal.esm.js';
  const code = readFileSync(id, 'utf8');
  const plugin = splitGeoid();
  const result = plugin.transform(code, id);
  const ids = [
    ...result.code.matchAll(/import geoidPart\d+ from ("[^"]+");/g),
  ].map((m) => JSON.parse(m[1]));
  assert.ok(ids.length > 1);
  const parts = ids.map((i) =>
    JSON.parse(
      plugin.load(plugin.resolveId(i)).slice('export default '.length),
    ),
  );
  assert.ok(parts.every((part) => part.length <= 1200000));
  assert.equal(
    parts.join('') === code.split('var data = "')[1].split('"')[0],
    true,
  );
  assert.throws(() => plugin.transform('const other=0', id), /module format/);
  assert.equal(plugin.transform('const other=0', 'entry.js'), undefined);
});
