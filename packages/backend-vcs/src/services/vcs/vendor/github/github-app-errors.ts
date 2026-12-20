import { VcsRepositoryBlockedError, VcsRepoUnavailableError } from "@maple/domain/http"
import { Schema, Option } from "effect"

//
// `GithubAppError` is internal to the GitHub layer; `GithubProvider` maps it to
// the generic `VcsProviderError` at the port boundary.

export class GithubAppError extends Schema.TaggedError<GithubAppError>()(
	"@maple/backend/vcs/GithubAppError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		// Which resource the failing call addressed, so the provider can tell an
		// installation-auth failure (the gone/suspended signal) from a repo-level one.
		scope: Schema.optionalKey(Schema.Literals(["installation", "repository"])),
		// Set when the failure is a rate limit too far out to wait through inline:
		// seconds until the budget returns. The provider maps this to VcsRateLimitedError.
		retryAfterSeconds: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** GitHub's answer for a resource that is gone or that this installation can no longer see. */
export const isGoneStatus = (status?: number) => status === 404 || status === 410

// GitHub answers 451 for a repository taken down for legal reasons, and carries
// the same `{"block":{"reason":"dmca"}}` body on the 403 variant. Neither clears
// on retry, so both are terminal — matched on the body rather than on 403 alone,
// which is otherwise an ordinary (retryable) permission failure.
export const BLOCK_BODY = /"block"\s*:|Repository access blocked/
export const isBlockedRepository = (error: GithubAppError) =>
	error.status === 451 || (error.status === 403 && BLOCK_BODY.test(error.message))

export type RepositoryListingError = GithubAppError | VcsRepoUnavailableError | VcsRepositoryBlockedError

// A gone or blocked repository is an answer the sync records, not a client fault. Failing with
// the anticipated domain error keeps the listing span out of error tracking.
export const toRepositoryListingError = (error: GithubAppError): RepositoryListingError => {
	if (error.retryAfterSeconds !== undefined) return error
	if (isBlockedRepository(error)) {
		return new VcsRepositoryBlockedError({
			message: error.message,
			...Option.match(Option.fromUndefinedOr(error.status), {
				onNone: () => undefined,
				onSome: (status) => ({ status }),
			}),
		})
	}
	if (isGoneStatus(error.status)) return new VcsRepoUnavailableError({ message: error.message })
	return error
}
