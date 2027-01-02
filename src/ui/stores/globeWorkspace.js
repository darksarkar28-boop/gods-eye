// Bind the active globe's renderer ports for workspace tools. Never retain a
// disposed viewer across a globe remount.
let current;
export function bindWorkspaceGlobe(ports) {
  current = ports;
  return () => {
    if (current === ports) current = undefined;
  };
}
export function workspaceGlobe() {
  return current;
}
