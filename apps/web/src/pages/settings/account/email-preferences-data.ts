// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Email preferences tab's reads, writes and the draft rules, as `page/settings/account/email-preferences`. */
import { DigestSubscriptionResponse, UpsertDigestSubscriptionRequest } from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { failureMessage, LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Clock, Effect, Predicate, Schema, String as Str, Option } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import * as Draft from "../shared/draft"
import { readQuery } from "../../../queries/define"
import { GetOverviewFacets } from "../../../queries/overview"

export const DigestDraft = Schema.Struct({
	dayOfWeek: Schema.Number,
	sendHour: Schema.Number,
	timezone: Schema.String,
	namespaces: Schema.Array(Schema.String),
	environments: Schema.Array(Schema.String),
})
export type DigestDraft = typeof DigestDraft.Type

export const DigestKind = Schema.Literals(["ops", "web"])
export type DigestKind = typeof DigestKind.Type

/** Monday first, as people read a week; values are `Date#getDay` numbers (0 = Sunday). */
export const DIGEST_DAYS = [
	{ value: 1, label: "Monday" },
	{ value: 2, label: "Tuesday" },
	{ value: 3, label: "Wednesday" },
	{ value: 4, label: "Thursday" },
	{ value: 5, label: "Friday" },
	{ value: 6, label: "Saturday" },
	{ value: 0, label: "Sunday" },
] as const

export const DIGEST_HOURS = Arr.makeBy(24, (hour) => ({
	value: hour,
	label: `${Str.padStart(2, "0")(String(hour))}:00`,
}))

/** The draft for someone with no subscription: the server's Monday 09:00, in the browser's zone. */
export const newDigestDraft = (browserZone: string | null): DigestDraft => ({
	dayOfWeek: 1,
	sendHour: 9,
	timezone: browserZone !== null && browserZone !== "" ? browserZone : "UTC",
	namespaces: [],
	environments: [],
})

const sorted = (values: ReadonlyArray<string>) => [...values].sort()

/** Scopes are sets: the same namespaces in another order is not an edit. */
export const sameDigestDraft = (a: DigestDraft, b: DigestDraft): boolean =>
	a.dayOfWeek === b.dayOfWeek &&
	a.sendHour === b.sendHour &&
	a.timezone === b.timezone &&
	Arr.join(sorted(a.namespaces), "\u0000") === Arr.join(sorted(b.namespaces), "\u0000") &&
	Arr.join(sorted(a.environments), "\u0000") === Arr.join(sorted(b.environments), "\u0000") &&
	a.namespaces.length === b.namespaces.length &&
	a.environments.length === b.environments.length

/** Every zone the browser knows plus UTC, the saved zone and the browser's, UTC first. */
export const digestTimeZoneOptions = (
	supported: ReadonlyArray<string>,
	saved: string,
	browserZone: string | null,
): ReadonlyArray<string> => {
	const zones = new Set([...supported, "UTC", saved])
	if (browserZone !== null && browserZone !== "") zones.add(browserZone)
	return [...zones].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : Str.localeCompare(b)(a)))
}

export const DigestEntry = Schema.Struct({
	email: Schema.NullOr(Schema.String),
	orgName: Schema.NullOr(Schema.String),
	/** `Intl`'s zones and the browser's own (the picker's options). */
	supportedZones: Schema.Array(Schema.String),
	browserZone: Schema.NullOr(Schema.String),
})
export type DigestEntry = typeof DigestEntry.Type

/** Who the digests go to, for which organization, and the zones to schedule them in. */
export class ReadDigestEntry extends Query.Service<ReadDigestEntry>()("maple/ReadDigestEntry", {
	success: DigestEntry,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => ({
			email: window.Clerk?.user?.primaryEmailAddress?.emailAddress ?? null,
			orgName: window.Clerk?.organization?.name ?? null,
			supportedZones: Intl.supportedValuesOf("timeZone"),
			browserZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		})),
	)
}

export const DigestTag = Query.Tag("digestSubscription")

const DIGEST_NOT_FOUND = "@maple/http/errors/DigestNotFoundError"

/** `null`: never subscribed (the 404), so Maple's defaults apply; any other error leaves the preferences unknown. */
export class GetDigestSubscription extends Query.Service<GetDigestSubscription>()(
	"maple/GetDigestSubscription",
	{
		success: Schema.NullOr(DigestSubscriptionResponse),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [DigestTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.digest.getSubscription().pipe(
					Effect.map((subscription): DigestSubscriptionResponse | null => subscription),
					Effect.catchIf(
						(error) => Predicate.isTagged(error, DIGEST_NOT_FOUND),
						() => Effect.succeed(null),
					),
					Effect.mapError(toLoadFailure),
				),
		),
	)
}

export const Facets = Schema.Struct({
	namespaces: Schema.Array(Schema.String),
	environments: Schema.Array(Schema.String),
})
export type Facets = typeof Facets.Type

const nonEmptyNames = (items: ReadonlyArray<{ readonly name: string }>) =>
	Arr.filter(
		Arr.map(items, (item) => item.name),
		(name) => name !== "",
	)

/** The snapped 24 h facets probe the overview and the namespace switcher share; none when it fails. */
export class ReadDigestFacets extends Query.Service<ReadDigestFacets>()("maple/ReadDigestFacets", {
	args: { orgId: Schema.String },
	success: Facets,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(({ orgId }: { readonly orgId: string }) =>
		Effect.flatMap(Clock.currentTimeMillis, (now) => {
			const range = snapRangeForCache({
				startTime: formatWarehouseDateTime(
					Num.subtract(now, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
				),
				endTime: formatWarehouseDateTime(now),
			})
			return readQuery(GetOverviewFacets, { orgId, startTime: range.startTime, endTime: range.endTime })
		}).pipe(
			// The facets carry an empty-string entry for "not reported", which a digest cannot pin to.
			Effect.map((response) => ({
				namespaces: nonEmptyNames(response.data.namespaces),
				environments: nonEmptyNames(response.data.environments),
			})),
			Effect.orElseSucceed(() => ({ namespaces: [], environments: [] })),
		),
	)
}

export const UpsertFields = Schema.Struct({
	dayOfWeek: Schema.optional(Schema.Number),
	sendHour: Schema.optional(Schema.Number),
	timezone: Schema.optional(Schema.String),
	namespaces: Schema.optional(Schema.Array(Schema.String)),
	environments: Schema.optional(Schema.Array(Schema.String)),
	webAnalyticsEnabled: Schema.optional(Schema.Boolean),
})
export type UpsertFields = typeof UpsertFields.Type

/** `enabled` always rides along: the upsert reads a missing value as on. */
export const upsertDigest = (enabled: boolean, fields: UpsertFields) =>
	Effect.flatMap(MapleInternalApiClient, (client) =>
		client.digest.upsertSubscription({
			payload: new UpsertDigestSubscriptionRequest({
				enabled,
				...Option.match(Option.fromUndefinedOr(fields.dayOfWeek), {
					onNone: () => undefined,
					onSome: (dayOfWeek) => ({ dayOfWeek }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.sendHour), {
					onNone: () => undefined,
					onSome: (sendHour) => ({ sendHour }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.timezone), {
					onNone: () => undefined,
					onSome: (timezone) => ({ timezone }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.namespaces), {
					onNone: () => undefined,
					onSome: (namespaces) => ({ namespaces }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.environments), {
					onNone: () => undefined,
					onSome: (environments) => ({ environments }),
				}),
				...Option.match(Option.fromUndefinedOr(fields.webAnalyticsEnabled), {
					onNone: () => undefined,
					onSome: (webAnalyticsEnabled) => ({
						webAnalyticsEnabled,
					}),
				}),
			}),
		}),
	).pipe(Effect.mapError((error) => failureMessage(toLoadFailure(error))))

/**
 * The email HTML carries org data, so it never runs on the app's origin: a sandboxed iframe with
 * no scripts and an opaque origin, popups allowed so its links still open.
 */
export class OpenDigestPreview extends Command.Service<OpenDigestPreview>()("account/OpenDigestPreview", {
	args: { html: Schema.String },
}) {
	static readonly layer = this.toLayer(({ html }) =>
		Effect.sync(() => {
			const win = window.open("", "_blank")
			if (win === null) return
			win.opener = null
			win.document.title = "Email preview"
			win.document.body.style.margin = "0"
			const frame = win.document.createElement("iframe")
			frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox")
			frame.srcdoc = html
			frame.style.cssText = "border:0;width:100vw;height:100vh;display:block"
			win.document.body.append(frame)
		}),
	)
}

export type DigestDraftState = Draft.DraftState<DigestDraft>
export const DigestDraftState = Draft.DraftState(DigestDraft)
