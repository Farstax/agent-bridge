import { requestsCliHelp } from "../src/cliHelp.js";
import { getProviderApiKeyCapability, verifyProviderApiKey } from "../src/providers/apiKeyAuth.js";
import { isManagedProviderId, PROVIDER_IDS } from "../src/providers/types.js";

const provider = process.argv[2];
if (requestsCliHelp(process.argv.slice(2))) {
  console.log("Usage: agent-bridge-verify-provider-api-key <provider>\nSupported providers: " + PROVIDER_IDS.filter(id => getProviderApiKeyCapability(id) !== null).join(", ") + ". Verifies the configured API key without printing it.");
} else if (process.argv.length !== 3 || !provider || !isManagedProviderId(provider)) {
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
