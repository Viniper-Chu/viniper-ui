import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackEndpoint } from "../../src/core/loopback";
import { requireExtensionEndpoint } from "../../src/features/extensions/extension-endpoint";

test("local services and the existing extension channel retain their advertised endpoint scopes", () => {
  assert.equal(requireExtensionEndpoint("http://localhost:1234/mcp").pathname, "/mcp");
  assert.equal(requireExtensionEndpoint("https://127.0.0.1/services").hostname, "127.0.0.1");
  assert.ok(isLoopbackEndpoint("http://[::1]/"));
  assert.throws(() => requireExtensionEndpoint("http://[::1]/"), /OUTBOUND_NETWORK_BLOCKED/u);
  assert.throws(() => requireExtensionEndpoint("https://example.org"), /OUTBOUND_NETWORK_BLOCKED/u);
  assert.equal(isLoopbackEndpoint("invalid"), false);
  assert.throws(() => requireExtensionEndpoint("invalid", "MCP_ENDPOINT_INVALID"), /MCP_ENDPOINT_INVALID/u);
  assert.throws(() => requireExtensionEndpoint("invalid"), TypeError);
});
