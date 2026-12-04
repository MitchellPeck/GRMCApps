// The paths that sit outside the hub sign-in on purpose: the player surface a
// television opens, gated on a per-screen token the routes check themselves
// (routes/player.ts). The same list as the narthextv-player router's rule in
// docker-compose.yml: keep the two in step. The playout script on the host
// reaches these directly on the loopback port.
const OPEN_PREFIXES = ["/player", "/api/player", "/assets/fonts"];

export function isOpenPath(path: string): boolean {
  return path === "/healthz" || OPEN_PREFIXES.some((prefix) => path.startsWith(prefix));
}
