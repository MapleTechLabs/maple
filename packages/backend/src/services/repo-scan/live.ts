import { Effect, Layer, Option } from "effect"
import { SandboxFetcher } from "@maple/backend/platform/bindings"
import { VcsSourceService } from "@maple/backend/services/integrations/vcs/VcsSourceService"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SandboxClient } from "@maple/backend/services/sandbox/client"
import { CloudflareRepoSandboxLive } from "@maple/backend/services/sandbox/CloudflareRepoSandbox"
import { RepoSandboxService } from "@maple/backend/services/sandbox/RepoSandboxService"
import { RepoScanner, RepoScanSinkLive } from "./RepoScanner"

/**
 * The VCS sync's repository scanner, over the sandbox Worker binding. Without that binding there is
 * no sink, so `VcsSyncService` neither queues nor runs repository scans on this deployment.
 */
export const RepoScanSinkFromSandbox = Layer.unwrap(
	Effect.map(SandboxFetcher, (binding) =>
		Option.isNone(binding)
			? Layer.empty
			: RepoScanSinkLive.pipe(
					Layer.provide(RepoScanner.layer),
					Layer.provide(RepoSandboxService.layer),
					Layer.provide(
						CloudflareRepoSandboxLive.pipe(
							Layer.provide(Layer.mergeAll(VcsSourceService.layer, SandboxClient.layer)),
						),
					),
					Layer.provide(Layer.mergeAll(OrganizationFeatureFlagsService.layer, VcsSyncQueue.layer)),
				),
	),
)
