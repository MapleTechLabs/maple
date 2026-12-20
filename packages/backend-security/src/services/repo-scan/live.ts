import { Effect, Layer, Option } from "effect"
import { SandboxFetcher } from "@maple/backend-platform/bindings"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { VcsSyncQueue } from "@maple/backend-vcs/VcsSyncQueue"
import { SecurityProductAccess } from "@maple/backend-security/security/SecurityProductAccess"
import { SandboxClient } from "@maple/backend-security/sandbox/client"
import { CloudflareRepoSandboxLive } from "@maple/backend-security/sandbox/CloudflareRepoSandbox"
import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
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
					Layer.provide(Layer.mergeAll(SecurityProductAccess.layer, VcsSyncQueue.layer)),
				),
	),
)
