import { getProviderApiKeyCapability, verifyProviderApiKey } from "../src/providers/apiKeyAuth.js";
import { isManagedProviderId } from "../src/providers/types.js";

const provider = process.argv[2];
if (process.argv.length !== 3 || !provider || !isManagedProviderId(provider)) {
  console.error("Usage: agent-bridge-verify-provider-api-key <provider>");
  process.exitCode = 2;
} else if (!getProviderApiKeyCapability(provider)) {
  console.error("Provider API-key verification unsupported");
  process.exitCode = 2;
} else {
  try {
    const verified = await verifyProviderApiKey(provider, { useCache: false });
    console.log(verified ? "Provider API key verified" : "Provider API-key verification failed");
    process.exitCode = verified ? 0 : 1;
  } catch {
    console.error("Provider API-key verification failed");
    process.exitCode = 1;
  }
}
