// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sources list's messages, and the writes that answer with them. */
import { SourceId } from "@maple/primitives"
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { SourcesListTag, SourcesUsageTag } from "../../queries/sources"

export const SourcesListMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ChangedSearch: { value: Schema.String },
	/** A paused row's Resume, in place. */
	ClickedResume: { id: SourceId },
	SucceededResume: {},
	FailedResume: { failure: LoadFailure },
})
export type SourcesListMessage = typeof SourcesListMessage.Type

/** `sources.resume`; the list is read again on success, so the row leaves "Not sending" once it sends. */
export class ResumeSource extends Command.Service<ResumeSource>()("sources/Resume", {
	args: { id: SourceId },
	success: SourcesListMessage,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.sources.resume({ params: { id } }).pipe(
					Effect.match({
						onSuccess: () => SourcesListMessage.SucceededResume(),
						onFailure: (error) =>
							SourcesListMessage.FailedResume({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

/** Try again: the list, and the volumes when they failed too. */
export class RetrySources extends Command.Service<RetrySources>()("sources/Retry", {
	args: { usage: Schema.Boolean },
	invalidates: ({ usage }) => (usage ? [SourcesListTag, SourcesUsageTag] : [SourcesListTag]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
