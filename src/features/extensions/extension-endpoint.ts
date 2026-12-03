import { isLoopbackHostname } from "../../core/loopback";

/** Keep the configured, staged and actually dispatched extension URL under the same policy. */
export function requireExtensionEndpoint(location: string, invalidUrlCode?: string): URL {
  let url: URL;
  try {
    url = new URL(location);
  } catch (error) {
    if (invalidUrlCode) throw new Error(invalidUrlCode);
    throw error;
  }
  // The existing extension channel admits IPv4/localhost only. Accepting
  // IPv6 for local model or diagnostic routes does not extend MCP authority.
  if (url.hostname === "[::1]" || !isLoopbackHostname(url.hostname.toLowerCase())) {
    throw new Error("OUTBOUND_NETWORK_BLOCKED");
  }
  return url;
}
