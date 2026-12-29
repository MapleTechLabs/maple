/** The command palette's own reads beside the services: the org's named alert objects and status pages. */
import { isManagedSignalType } from "@maple/domain/http"
import { SloPublicId, StatusPagePublicId, UptimeMonitorPublicId } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { Array as Arr, Effect, Schema } from "effect"
import { ruleHref } from "../kit/alert-links"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../platform/api-clients"
import { RecordLastApiTrace } from "../platform/last-api-trace"
import { AppRoute, hrefOf } from "../route"
import { listAllPages } from "./alerts-snapshot"

/** One of them as the palette lists it. */
export const PaletteResource = Schema.Struct({
	kind: Schema.Literals(["rule", "monitor", "slo", "status-page"]),
	id: Schema.String,
	title: Schema.String,
	href: Schema.String,
})
export type PaletteResource = typeof PaletteResource.Type

const encodeMonitorId = Schema.encodeSync(UptimeMonitorPublicId)
const encodeSloId = Schema.encodeSync(SloPublicId)
const encodePageId = Schema.encodeSync(StatusPagePublicId)

/** The lists that answered, and the names of those that failed, which no search covers. */
export const PaletteResources = Schema.Struct({
	items: Schema.Array(PaletteResource),
	unread: Schema.Array(Schema.String),
})
export type PaletteResources = typeof PaletteResources.Type

/** A failed list leaves the others to answer and is named; one the viewer may not read is not. */
const listed = (name: string) =>
	Effect.match({
		onSuccess: (items: ReadonlyArray<PaletteResource>): PaletteResources => ({ items, unread: [] }),
		onFailure: (error: unknown): PaletteResources => ({
			items: [],
			unread: toLoadFailure(error).type === "permission_error" ? [] : [name],
		}),
	})

/** Alert rules, uptime monitors, SLOs and status pages by name, asked for once something is typed. */
export class ReadPaletteResources extends Query.Service<ReadPaletteResources>()(
	"shell/ReadPaletteResources",
	{
		args: { orgId: Schema.String },
		success: PaletteResources,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				Effect.map(
					Effect.all(
						[
							listAllPages((query) => client.alertRules.list({ query })).pipe(
								Effect.map((rules) =>
									Arr.map(
										// A monitor's or an SLO's own rule is reached from the monitor or the SLO.
										Arr.filter(rules, (rule) => !isManagedSignalType(rule.signal_type)),
										(rule): PaletteResource => ({
											kind: "rule",
											id: rule.id,
											title: rule.name,
											href: ruleHref(rule.id),
										}),
									),
								),
								listed("alert rules"),
							),
							listAllPages((query) => client.uptimeMonitors.list({ query })).pipe(
								Effect.map(
									Arr.map((monitor): PaletteResource => ({
										kind: "monitor",
										id: monitor.id,
										title: monitor.name,
										href: hrefOf(
											AppRoute.AlertsUptimeMonitor({
												monitorId: encodeMonitorId(monitor.id),
												search: {},
											}),
										),
									})),
								),
								listed("uptime monitors"),
							),
							listAllPages((query) => client.slos.list({ query })).pipe(
								Effect.map(
									Arr.map((slo): PaletteResource => ({
										kind: "slo",
										id: slo.id,
										title: slo.name,
										href: hrefOf(
											AppRoute.AlertsSlo({ sloId: encodeSloId(slo.id), search: {} }),
										),
									})),
								),
								listed("SLOs"),
							),
							listAllPages((query) => client.statusPages.list({ query })).pipe(
								Effect.map(
									Arr.map((page): PaletteResource => ({
										kind: "status-page",
										id: page.id,
										title: page.name,
										href: hrefOf(
											AppRoute.StatusPage({
												pageId: encodePageId(page.id),
												search: {},
											}),
										),
									})),
								),
								listed("status pages"),
							),
						],
						{ concurrency: "unbounded" },
					),
					(lists): PaletteResources => ({
						items: Arr.flatMap(lists, (list) => list.items),
						unread: Arr.flatMap(lists, (list) => list.unread),
					}),
					// "Inspect trace for last API request" is about the page's request, not these.
				).pipe(Effect.provideService(RecordLastApiTrace, false))
		}),
	)
}
