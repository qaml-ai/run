// ObsDrawer checks focus one frame after unmount and again 150ms later.
// Let both callbacks finish before Vitest removes jsdom's document.
export function waitForDrawerFocus() {
  return new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 150)));
}
