// The quota endpoint gates its groups by client version: 1.x only returns the
// Claude/GPT group, 2.x adds Gemini, and the hub build adds Gemini 4 Argon.
const USER_AGENT_VERSION = "2.25.0";

export function antigravityHubUserAgent(platform: string, architecture: string): string {
  return `antigravity/hub/${USER_AGENT_VERSION} (aidev_client; os_type=${platform}; arch=${architecture})`;
}
