import { Layer } from "effect"
import { VcsCommitService } from "./services/vcs/VcsCommitService"
import { VcsProviderRegistry } from "./services/vcs/VcsProviderRegistry"
import { VcsSourceService } from "./services/vcs/VcsSourceService"
import { VcsSyncQueue } from "./services/vcs/VcsSyncQueue"
import { VcsWebhookDedupeService } from "./services/vcs/VcsWebhookDedupeService"
import { GithubConnectService } from "./services/vcs/vendor/github/GithubConnectService"

/** VCS repository, sync queue, webhook dedupe, and provider connection services. */
export const VcsServicesLive = Layer.mergeAll(
	VcsProviderRegistry.layer,
	VcsSyncQueue.layer,
	VcsWebhookDedupeService.layer,
	GithubConnectService.layer,
	VcsCommitService.layer,
	VcsSourceService.layer,
)
