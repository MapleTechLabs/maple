import {
	VcsInstallationGoneError,
	VcsProviderError,
	VcsRateLimitedError,
	VcsRepositoryBlockedError,
	VcsRepoUnavailableError,
} from "@maple/domain/http"
import { Schema } from "effect"
import {
	GithubAppError,
	isBlockedRepository,
	isGoneStatus,
	type RepositoryListingError,
} from "./github-app-errors"

// Classify a GitHub HTTP failure into a semantic VCS error. HTTP-status
// knowledge lives here and in the client, never in the orchestrator, which only
// sees the semantic outcome. A rate limit (carrying `retryAfterSeconds`) becomes a
// VcsRateLimitedError; a gone/410 on the installation-auth call is the
// authoritative disconnect signal; on a repo call it means the repo is gone;
// everything else (incl. 401/403/5xx) is transient and retryable. The repository
// listings classify gone and blocked repos themselves and pass them through.
export const toVcsError = (
	error: RepositoryListingError,
):
	| VcsProviderError
	| VcsInstallationGoneError
	| VcsRepoUnavailableError
	| VcsRepositoryBlockedError
	| VcsRateLimitedError => {
	if (!Schema.is(GithubAppError)(error)) return error
	if (error.retryAfterSeconds !== undefined) {
		return new VcsRateLimitedError({
			message: error.message,
			retryAfterSeconds: error.retryAfterSeconds,
		})
	}
	if (isBlockedRepository(error)) {
		return new VcsRepositoryBlockedError({
			message: error.message,
			...(!(error.status === undefined) ? { status: error.status } : undefined),
		})
	}
	if (isGoneStatus(error.status)) {
		if (error.scope === "installation") return new VcsInstallationGoneError({ message: error.message })
		if (error.scope === "repository") return new VcsRepoUnavailableError({ message: error.message })
	}
	return new VcsProviderError({
		message: error.message,
		...(!(error.status === undefined) ? { status: error.status } : undefined),
		...(!(error.cause === undefined) ? { cause: error.cause } : undefined),
	})
}

// Commit fetches fold rate limits into a partial result (see `VcsCommitFetch.next`),
// so a rate-limit error never reaches this path. Narrow the mapper accordingly so
// `fetchCommits` keeps the port's 3-way error channel (no VcsRateLimitedError).
export const toVcsCommitError = (
	error: RepositoryListingError,
): VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError => {
	const mapped = toVcsError(error)
	return mapped._tag === "@maple/http/errors/VcsRateLimitedError"
		? new VcsProviderError({ message: mapped.message })
		: mapped
}

// The billing report has no repository scope: what is left is the rate limit, the installation
// being gone, and everything else.
export const toBillingError = (
	error: GithubAppError,
): VcsProviderError | VcsInstallationGoneError | VcsRateLimitedError => {
	const mapped = toVcsError(error)
	return mapped._tag === "@maple/http/errors/VcsRepoUnavailableError" ||
		mapped._tag === "@maple/http/errors/VcsRepositoryBlockedError"
		? new VcsProviderError({ message: mapped.message })
		: mapped
}
