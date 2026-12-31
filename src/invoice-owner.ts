import { ApiKey } from "./types.js";
import { apiKeyLookupId } from "./api-keys.js";
import { StoredUser, userStore } from "./user-store.js";

export function resolveOwnerId(apiKeyRecord: ApiKey): string {
  const keyId = apiKeyLookupId(apiKeyRecord.key);
  const user = userStore.findByApiKey(apiKeyRecord.key) || userStore.findByApiKey(keyId);
  if (user) return ownerIdForUser(user);
  return `key:${keyId}`;
}

export function ownerIdForUser(user: StoredUser): string {
  return `user:${user.id}`;
}

export function ownerTier(apiKeyRecord: ApiKey): import("./types.js").Tier {
  const keyId = apiKeyLookupId(apiKeyRecord.key);
  const user = userStore.findByApiKey(apiKeyRecord.key) || userStore.findByApiKey(keyId);
  return user?.tier || apiKeyRecord.tier;
}
