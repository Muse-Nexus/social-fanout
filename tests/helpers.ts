import type { SocialPublisherAdapter } from "../src/adapters/types.js";

export function createTestAdapter(): SocialPublisherAdapter {
  return {
    async listAccounts() {
      return [
        {
          id: "acct_test",
          platform: "instagram",
          displayName: "Test Instagram",
          status: "connected"
        }
      ];
    },
    async publishPost(request) {
      return {
        ok: true,
        provider: "mock",
        providerPostId: `test_${request.accountId}`,
        status: "queued"
      };
    }
  };
}
