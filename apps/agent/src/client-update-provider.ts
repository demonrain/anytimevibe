import type { OutgoingHttpHeaders } from "node:http";
import { CancellationToken } from "electron-updater";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider";

/** Bound metadata only, never apply this short deadline to installer downloads. */
const UPDATE_METADATA_TIMEOUT_MS = 15_000;

/**
 * electron-updater 6.6.2's default timeout depends on a Node `socket` event,
 * which Electron ClientRequest does not expose. Supply its real cancellation
 * token so redirects and stalled response bodies are aborted before fallback.
 * Keep the generic provider's native parsing, version checks and file resolution.
 */
export function boundedUpdateFeed(url: string): {
  provider: "custom";
  updateProvider: new (options: unknown, updater: ConstructorParameters<typeof GenericProvider>[1],
    runtimeOptions: ConstructorParameters<typeof GenericProvider>[2]) => GenericProvider;
} {
  return {
    provider: "custom" as const,
    updateProvider: class extends GenericProvider {
      private metadataToken: CancellationToken | undefined;

      constructor(_options: unknown, updater: ConstructorParameters<typeof GenericProvider>[1],
        runtimeOptions: ConstructorParameters<typeof GenericProvider>[2]) {
        super({ provider: "generic", url }, updater, {
          ...runtimeOptions, isUseMultipleRangeRequest: false
        });
      }

      override async getLatestVersion() {
        const token = new CancellationToken();
        this.metadataToken = token;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; token.cancel(); }, UPDATE_METADATA_TIMEOUT_MS);
        try {
          return await super.getLatestVersion();
        } catch (error) {
          if (timedOut) throw new Error("更新源响应超时（15 秒），请检查网络后重试。");
          throw error;
        } finally {
          clearTimeout(timer);
          token.dispose();
          this.metadataToken = undefined;
        }
      }

      protected override httpRequest(url: URL, headers?: OutgoingHttpHeaders | null, token?: CancellationToken) {
        return super.httpRequest(url, headers, this.metadataToken ?? token);
      }
    }
  };
}
