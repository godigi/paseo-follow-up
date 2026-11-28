/**
 * One config-to-URL rule for the worker and standalone bridge (inlined by scripts/build.mjs).
 * Match Paseo's getMainListenAddress: socket/pipe paths are literal; TCP lists use the trimmed first entry.
 */
export function daemonUrl(config, override) {
  if (override) return override;
  const listen = config.daemon?.listen ?? "127.0.0.1:6767";
  if (listen.startsWith("pipe://") || listen.startsWith("unix://")) return `ws+unix://${listen.slice(7)}:/ws`;
  if (listen.startsWith("\\\\.\\pipe\\") || listen.startsWith("/") || listen.startsWith("~")) return `ws+unix://${listen}:/ws`;
  const main = listen.split(",", 1)[0].trim();
  return `ws://${/^\d+$/.test(main) ? `127.0.0.1:${main}` : main}/ws`;
}
