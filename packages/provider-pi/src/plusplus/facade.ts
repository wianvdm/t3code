// The one place ++ provider-pi code reaches upstream provider-pi internals, so an upstream reshape is fixed here.
export {
  buildPiT3McpExtensionSource,
  type PiContextBridgeExtensionPayload,
} from "../server/mcpExtensionSource.ts";
