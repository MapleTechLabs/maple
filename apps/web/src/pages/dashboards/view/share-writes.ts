/** The view's share link writes, and the page origin the links are built on. */
import { DashboardId, DashboardVersionId } from "@maple/domain/http"
import { errorMessageOf } from "../model/kit/store"
import { Command } from "effect/ui"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Number as Num, Clock, DateTime, Effect, Schema } from "effect"
import { ShareWrite } from "./lib/share"
import { ReadDashboardShares, ReadDashboardVersions } from "../../../queries/dashboard-view"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { ViewMessage } from "./messages"

const decodeDashboardId = Schema.decodeUnknownEffect(DashboardId)

/** `window.location.origin`, read when a dialog opens: links are `<origin>/share/<token>`. */
export class ReadShareOrigin extends Command.Service<ReadShareOrigin>()("dashboard-view/ReadShareOrigin", {
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => ViewMessage.ReadShareOrigin({ origin: window.location.origin })),
	)
}

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** One share write; the page reads the list again after each. */
export class WriteBoardShare extends Command.Service<WriteBoardShare>()("dashboard-view/WriteShare", {
	args: { dashboardId: Schema.String, write: ShareWrite },
	success: ViewMessage,
	invalidates: ({ dashboardId }) => [ReadDashboardShares.entry({ dashboardId })],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId, write }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						const chart = (widgetId: string) => ({ params: { id, widget_id: widgetId } })
						switch (write._tag) {
							case "SetBoardMode":
								if (write.access === "off")
									yield* client.dashboards.revokeShare({ params: { id } })
								else
									yield* client.dashboards.upsertShare({
										params: { id },
										payload: { mode: write.access },
									})
								return
							case "SetBoardExpiry": {
								const now = yield* Clock.currentTimeMillis
								yield* client.dashboards.upsertShare({
									params: { id },
									payload: {
										mode: write.mode,
										expiresAt:
											write.days === null
												? null
												: DateTime.formatIso(
														DateTime.makeUnsafe(
															Num.sum(now, Num.multiply(write.days, DAY_MS)),
														),
													),
									},
								})
								return
							}
							case "RotateBoard":
								yield* client.dashboards.rotateShare({ params: { id } })
								return
							case "RotateChart":
								yield* client.dashboards.rotateWidgetShare(chart(write.widgetId))
								return
							case "MintChart":
								yield* client.dashboards.upsertWidgetShare({
									...chart(write.widgetId),
									payload: { mode: "public" },
								})
								return
						}
					}).pipe(
						Effect.match({
							onFailure: (error) =>
								ViewMessage.CompletedShareWrite({ error: displayError(error).message }),
							onSuccess: () => ViewMessage.CompletedShareWrite({ error: null }),
						}),
					),
		),
	)
}

const decodeVersionId = Schema.decodeUnknownEffect(DashboardVersionId)

/** Restores a version: the server cuts a new version from it, which the live board echoes. */
export class RestoreBoardVersion extends Command.Service<RestoreBoardVersion>()(
	"dashboard-view/RestoreVersion",
	{
		args: { dashboardId: Schema.String, versionId: Schema.String, versionNumber: Schema.Number },
		success: ViewMessage,
		invalidates: ({ dashboardId }) => [ReadDashboardVersions.entry({ dashboardId })],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId, versionId, versionNumber }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						const version_id = yield* decodeVersionId(versionId)
						yield* client.dashboards.restoreVersion({ params: { id, version_id } })
					}).pipe(
						Effect.match({
							onFailure: (error) =>
								ViewMessage.CompletedRestore({ versionNumber, error: errorMessageOf(error) }),
							onSuccess: () => ViewMessage.CompletedRestore({ versionNumber, error: null }),
						}),
					),
		),
	)
}
