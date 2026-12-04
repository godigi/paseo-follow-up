/**
 * Follow-up's daemon address and connection rules (worker, standalone bridge, update watchdog), on top of the kit's
 * shared `daemon-endpoint` module (vendored in server/daemon-endpoint/; scripts/build.mjs inlines both). The URL is
 * the form Follow-up passes around (the watchdog gets it in its job), so a socket or pipe stays `ws+unix://<path>:/ws`
 * and each client turns it back into the kit's endpoint where it connects.
 */
import { describeConnectFailure, endpointFromListen, endpointFromUrl, findWebSocket, webSocketFactory } from "./daemon-endpoint/index.mjs";

/**
 * One config-to-URL rule. Match Paseo's getMainListenAddress (the kit's endpointFromListen): socket/pipe paths are
 * literal; TCP lists use the trimmed first entry; `override` (PASEO_DAEMON_URL) wins.
 */
export function daemonUrl(config, override) {
  if (override) return override;
  const endpoint = endpointFromListen(config.daemon?.listen);
  return endpoint.socketPath === null ? endpoint.url : `ws+unix://${endpoint.socketPath}:/ws`;
}

/** The socket or pipe path of a `ws+unix://<path>:/ws` address (a leading `~` is `home`), or null for TCP. */
export function daemonSocketPath(url, home) {
  return endpointFromUrl(url, home).socketPath;
}

/**
 * The `ws` package Paseo ships beside its client (`entry`, the client's resolved path), or null. Node's built-in
 * WebSocket, DaemonClient's default, can't open a socket or a pipe.
 */
export function socketBesideClient(entry) {
  return findWebSocket([() => entry]);
}

/**
 * The WebSocket every Follow-up daemon client opens (worker, bridge, update watchdog), for every way Paseo listens:
 * `WebSocket` is the `ws` package Paseo ships beside its client, given the path for a socket or pipe, as Paseo's own
 * CLI connects. A DaemonClient left on its default uses Node's built-in WebSocket, which rejects `ws+unix://`
 * ("expected a ws: or wss: url"), so a daemon listening on a socket was never reached (daemon-clients-reach-every-listener).
 */
export function daemonSocketFactory(WebSocket, home) {
  return (url, options) => {
    const endpoint = endpointFromUrl(url, home);
    return webSocketFactory(WebSocket, endpoint)(endpoint.url, options);
  };
}

/** A connection failure as one log line: the address (no credentials, no query) and the client's own reason. */
export function daemonFailure(url, error) {
  return describeConnectFailure(endpointFromUrl(url), error);
}
