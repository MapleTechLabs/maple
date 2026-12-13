import { VcsWebhookParseError } from "@maple/domain/http"
import { Effect } from "effect"
import { GITHUB_PROVIDER as PROVIDER } from "./github-connection"

export const parseError = (message: string) => new VcsWebhookParseError({ message })

// Decode an event payload, logging the structured cause server-side (so schema
// drift is diagnosable) while returning a generic 400-mapped error to the caller.
// The child span carries the event and (on failure) the stable `invalid_payload`
// parse-error reason so a schema-drift rejection is filterable from a trace.
export const parsePayload = <A, E>(event: string, decoded: Effect.Effect<A, E>) =>
	decoded.pipe(
		Effect.tapError((cause) =>
			Effect.gen(function* () {
				yield* Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "rejected",
					"vcs.webhook.parse_error": "invalid_payload",
				})
				yield* Effect.logWarning("[GitHub] Invalid GitHub webhook payload").pipe(
					Effect.annotateLogs({ provider: PROVIDER, event, cause: String(cause) }),
				)
			}),
		),
		Effect.mapError(() => parseError(`Invalid ${event} payload`)),
		Effect.withSpan("GithubProvider.parsePayload", {
			attributes: { "vcs.provider": PROVIDER, "vcs.webhook.event": event },
		}),
	)
