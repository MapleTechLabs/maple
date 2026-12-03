// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The share page's token: the redacted board it resolves to, or the reason it can't be shown. */
import * as Policy from "@maple/domain/policy"
import { DashboardSectionSchema } from "@maple/widgets/dashboard"
import { Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { MapleApiV2Client } from "../../platform/api-clients"
import { type ShareError, ShareResolve, SharedDashboard } from "../pages/share/def"

const SHARE_UNAVAILABLE_MESSAGE = "Couldn't load this dashboard. Try again later."

const decodeDashboard = Schema.decodeUnknownEffect(SharedDashboard)
const decodeSections = Schema.decodeUnknownOption(Schema.Array(DashboardSectionSchema))
const decodeSectionsField = Schema.decodeUnknownOption(Schema.Struct({ sections: Schema.Unknown }))

/** Sections that fail to decode render an ungrouped board, never a dead page. */
export const sectionsOf = (dashboard: unknown) =>
	Option.getOrElse(
		Option.flatMap(decodeSectionsField(dashboard), ({ sections }) => decodeSections(sections)),
		() => [],
	)

const decodeObject = (value: unknown): Readonly<Record<string, unknown>> =>
	Option.getOrElse(
		Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(value),
		() => ({}),
	)

const decodeEnvelope = Schema.decodeUnknownOption(
	Schema.Struct({ error: Schema.Struct({ _tag: Schema.String }) }),
)
/** The v2 envelope's message (`{ error: { message } }`). */
export const decodeErrorMessage = Schema.decodeUnknownOption(
	Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
)
const decodeTagged = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

/** The error's tag: the v2 envelope's (`{ error: { _tag } }`), or the error's own. */
const tagOf = (error: unknown): string =>
	Option.getOrElse(
		Option.orElse(
			Option.map(decodeEnvelope(error), (envelope) => envelope.error._tag),
			() => Option.map(decodeTagged(error), (tagged) => tagged._tag),
		),
		() => "",
	)

export const toShareError = (error: unknown): ShareError => {
	switch (tagOf(error)) {
		case "@maple/http/errors/ShareSignInRequiredError":
			return { _tag: "SignInRequired" }
		case "@maple/http/errors/ShareWrongOrgError":
			return { _tag: "WrongOrg" }
		case "@maple/http/errors/ShareForbiddenError":
			return {
				_tag: "Forbidden",
				message: Option.getOrElse(
					Option.map(decodeErrorMessage(error), (envelope) => envelope.error.message),
					() => Policy.denialFor("telemetry:read").message,
				),
			}
		case "@maple/http/errors/ShareRateLimitedError":
			return { _tag: "RateLimited" }
		case "@maple/http/errors/ShareNotFoundError":
			return { _tag: "NotFound" }
		default:
			return { _tag: "Unavailable", message: SHARE_UNAVAILABLE_MESSAGE }
	}
}

/** Resolves once per token; every failure is an answer (`Failed`), so the page draws its card. */
export class ResolveShareLink extends Query.Service<ResolveShareLink>()("maple/ResolveShareLink", {
	args: { token: Schema.String },
	success: ShareResolve,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ token }: { readonly token: string }) =>
					client.sharePublic.resolve({ payload: { token } }).pipe(
						Effect.flatMap((response) =>
							decodeDashboard({
								mode: response.mode,
								scope: response.scope,
								embeddable: response.embeddable,
								dashboard: {
									...decodeObject(response.dashboard),
									sections: sectionsOf(response.dashboard),
								},
							}),
						),
						Effect.map((share): ShareResolve => ({ _tag: "Ready", share })),
						Effect.catch((error) =>
							Effect.succeed<ShareResolve>({ _tag: "Failed", error: toShareError(error) }),
						),
					),
		),
	)
}
