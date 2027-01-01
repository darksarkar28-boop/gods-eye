// Partition only the static entry graph. Keep mutually importing modules together
// and group adjacent components in dependency order to avoid chunk cycles.
// Lazy renderer, geoid and translation boundaries remain under Rollup's control.
export function partitionEntry(entry, info, budget = 1100000) {
  const order = new Map(),
    low = new Map(),
    stack = [],
    active = new Set(),
    groups = new Map();
  let number = 0,
    bytes = 0;
  function visit(id) {
    const node = info(id);
    if (!node || node.isExternal) return;
    const index = order.size;
    order.set(id, index);
    low.set(id, index);
    stack.push(id);
    active.add(id);
    for (const dep of node.importedIds) {
      if (!order.has(dep)) {
        visit(dep);
        if (low.has(dep)) low.set(id, Math.min(low.get(id), low.get(dep)));
      } else if (active.has(dep))
        low.set(id, Math.min(low.get(id), order.get(dep)));
    }
    if (low.get(id) !== index) return;
    const component = [];
    let size = 0;
    for (;;) {
      const member = stack.pop();
      active.delete(member);
      component.push(member);
      size += Buffer.byteLength(info(member).code || '');
      if (member === id) break;
    }
    if (bytes && bytes + size > budget) {
      number++;
      bytes = 0;
    }
    for (const member of component) groups.set(member, 'app-' + number);
    bytes += size;
  }
  visit(entry);
  return groups;
}

// The dependency embeds a 2.77 MB base64 literal. Load it with the geoid
// module only. Joining strings before decoding preserves every grid sample.
const prefix = '\0gev-geoid-';
export function splitGeoid() {
  const parts = new Map();
  return {
    name: 'split-geoid',
    resolveId(id) {
      if (parts.has(id)) return id;
    },
    load(id) {
      if (parts.has(id))
        return 'export default ' + JSON.stringify(parts.get(id));
    },
    transform(code, id) {
      if (!id.endsWith('/egm96-universal/dist/egm96-universal.esm.js')) return;
      const match = /var data = "([A-Za-z0-9+/=]+)";/.exec(code);
      if (!match)
        throw new Error('Review changed EGM96 module format before publishing');
      const fields = [],
        imports = [];
      for (let i = 0; i < match[1].length; i += 1200000) {
        const key = prefix + fields.length;
        const field = 'geoidPart' + fields.length;
        parts.set(key, match[1].slice(i, i + 1200000));
        imports.push('import ' + field + ' from ' + JSON.stringify(key) + ';');
        fields.push(field);
      }
      return {
        code:
          imports.join('\n') +
          '\n' +
          code.replace(
            match[0],
            'var data = [' + fields.join(',') + "].join('');",
          ),
        map: null,
      };
    },
  };
}

export function browserChunks() {
  let groups;
  return {
    plugins: [splitGeoid()],
    output: {
      onlyExplicitManualChunks: true,
      manualChunks(id, { getModuleIds, getModuleInfo }) {
        if (id.startsWith(prefix)) return id.slice(1);
        if (!groups) {
          const entry = Array.from(getModuleIds()).find((key) =>
            key.endsWith('/src/main.js'),
          );
          groups = entry ? partitionEntry(entry, getModuleInfo) : new Map();
        }
        return groups.get(id);
      },
    },
  };
}
