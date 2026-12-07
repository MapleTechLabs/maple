// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page's update: retries, the alerting switch, the delete and the charts. */
import * as Chart from "@maple/views/charts/chart"
import { slosTabHref } from "../../../model/alerts/shared/slo-commands"
import { Navigate, ReconnectOrgCollections, toast } from "../../../app-requests"
import { RefreshSlo, RefreshSloHistory, RefreshSloStatus } from "../../../queries/slo"
import { canManage, incidentsOf, type SloDef, sloIdOf, valueOf } from "./def"
import { DeleteSlo, ToggleSloAlerting } from "./messages"

type Update = Parameters<typeof SloDef.make>[0]["update"]

export const sloUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ClickedRetry: ($) => $.run(RefreshSlo.make({})),
	ClickedRetryStatus: ($) => $.run(RefreshSloStatus.make({})),
	ClickedRetryHistory: ($) => $.run(RefreshSloHistory.make({})),
	// Live sync gave up before answering: read the plain-HTTP `/v2` snapshots and reconnect once.
	ChangedLiveIncidents: ($, { isUnavailable }) =>
		!isUnavailable || $.model.isSnapshotRequested
			? $.model
			: $.evolve({ isSnapshotRequested: true }).run(ReconnectOrgCollections.make({})),
	// A stopped shape syncs again on fresh collections; after a failed snapshot, wait on live sync afresh.
	ClickedRetryIncidents: ($) => {
		const reconnect = ReconnectOrgCollections.make({})
		return $.model.isSnapshotRequested && incidentsOf($.model, $.queries).isUnavailable
			? $.evolve({ isSnapshotRequested: false, syncAttempt: $.model.syncAttempt + 1 }).run(reconnect)
			: $.run(reconnect)
	},
	ClickedToggleAlerting: ($) => {
		const slo = valueOf($.queries.slo)
		return slo === null || $.model.isTogglingAlerting || !canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isTogglingAlerting: true }).run(
					ToggleSloAlerting.make({
						orgId: $.props.context.orgId,
						sloId: slo.id,
						enabled: !slo.alerting.enabled,
					}),
				)
	},
	// The PATCH answers with the SLO as saved: the command writes it into the page's read.
	SucceededToggleAlerting: ($, { slo }) =>
		$.evolve({ isTogglingAlerting: false }).run(
			toast("success", slo.alerting.enabled ? "Alerting turned on" : "Alerting turned off"),
		),
	FailedToggleAlerting: ($, { failure }) =>
		$.evolve({ isTogglingAlerting: false }).run(
			toast("error", "Couldn't update alerting", failure.message),
		),
	ClickedDelete: ($) => (canManage($.props, $.queries.grants) ? $.evolve({ isDeleteOpen: true }) : $.model),
	// Escape and Cancel are ignored while the delete runs.
	RequestedCloseDeleteDialog: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false })),
	ClickedConfirmDelete: ($) => {
		const sloId = sloIdOf($.props)
		return sloId === null || $.model.isDeleting || !canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isDeleting: true }).run(DeleteSlo.make({ sloId }))
	},
	// The page stays deleting until it is gone: nothing is left to click on the way out.
	SucceededDeleteSlo: ($) =>
		$.run(
			Navigate.make({
				url: slosTabHref(),
				isReplace: true,
				toast: { type: "success", title: "SLO deleted", description: "" },
			}),
		),
	FailedDeleteSlo: ($, { failure }) =>
		$.evolve({ isDeleting: false }).run(toast("error", "Couldn't delete the SLO", failure.message)),
	GotBudgetChartMessage: ($, { message }) =>
		$.evolve({ budgetChart: Chart.update($.model.budgetChart, message) }),
	GotSliChartMessage: ($, { message }) => $.evolve({ sliChart: Chart.update($.model.sliChart, message) }),
}
