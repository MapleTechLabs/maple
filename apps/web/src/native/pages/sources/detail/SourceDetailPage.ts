// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sources/$sourceId` (Effect UI): one source's overview, setup or connection, and settings. The
 * header pauses, resumes, rolls and deletes; an integration source's Connection tab is the
 * integration's own card, focused on what the source stands for.
 */
import { Component } from "@effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../../route"
import { RESUME_COPY } from "../../../../page/sources/kit/data"
import { hasOwnRemoval } from "../../../../page/sources/kit/integration"
import { focusIdOf, sourceHref } from "../../../../page/sources/kit/shared"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { integrationQueryLayers } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListSources } from "../../../queries/sources"
import { ConnectWindow } from "../../integrations/detail/connect-window"
import {
	CompleteOAuthReturn,
	DisconnectIntegration,
	SelectGithubInstallation,
	TrackIntegration,
} from "../../integrations/detail/detail-commands"
import { providerCardLayers } from "../../integrations/detail/provider-cards"
import { RetryStatuses } from "../../integrations/hub-messages"
import { ConnectionEvent } from "./connection-events"
import { foundOf, SourceDetailDef, type SourceDetailProps, sourceIdOf, tabOf } from "./def"
import {
	DeleteSource,
	detailCommandLayers,
	PauseSource,
	ReadDetailClock,
	ResumeSourceDetail,
	RetrySource,
	RollSourceToken,
} from "./messages"
import { settingsTabLayers } from "./SettingsTab"
import { SourceDetailView } from "./view"

type Impl = Parameters<typeof SourceDetailDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ClickedResume: unknown }>["ClickedResume"]>[0]

const SOURCES_HREF = hrefOf(AppRoute.Sources({ search: {} }))

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** Sources, then the source's name (or "Not found"), as the Foldkit page's trail. */
export const breadcrumbsOf = (props: SourceDetailProps, name: string | null) => [
	{ label: "Sources", href: SOURCES_HREF },
	{ label: sourceIdOf(props)._tag === "None" ? "Not found" : (name ?? "Source") },
]

const sourceOf = ($: Pick<Step, "props" | "queries">) => foundOf($.props, $.queries.list)

/** The source a write goes to: none while another write is in flight. */
const writable = ($: Step) => {
	const source = sourceOf($)
	return source === null || $.model.busy !== null ? null : source.id
}

/**
 * Google Cloud and AWS remove through their own dialog (cleanup script first): the card opens it on
 * the Connection tab. The rest confirm here; a connector already gone deletes through the generic dialog.
 */
const clickedDelete = ($: Step) => {
	const source = sourceOf($)
	const focus = source === null ? null : focusIdOf(source)
	if (source === null || !hasOwnRemoval(source) || focus === null) return $.evolve({ deleteOpen: true })
	const isAws = source.platform === "aws"
	const ids = isAws
		? AsyncResult.isSuccess($.queries.aws)
			? Arr.map($.queries.aws.value.connections, (entry): string => entry.id)
			: null
		: AsyncResult.isSuccess($.queries.gcp)
			? Arr.map($.queries.gcp.value.connectors, (entry): string => entry.id)
			: null
	if (ids === null)
		return $.run(
			isAws
				? toast("error", "Couldn't load the AWS connection", "Try again in a moment.")
				: toast("error", "Couldn't load the Google Cloud connection", "Try again in a moment."),
		)
	if (!ids.includes(focus)) return $.evolve({ deleteOpen: true })
	// Intended: the removal opens over the Connection tab, where the card that owns it is mounted.
	const removing = $.evolve({ removing: true })
	return tabOf($.props, source, $.queries.grants) === "connection"
		? removing
		: removing.run(Navigate.make({ url: sourceHref(source, "connection"), isReplace: false }))
}

export const sourceDetailImpl: Impl = {
	init: ($) =>
		$.set({
			nowMs: null,
			busy: null,
			rollOpen: false,
			deleteOpen: false,
			revealed: null,
			chart: Chart.init(),
			removing: false,
		}).run(ReadDetailClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
		PickedPause: ($, { hours }) => {
			const id = writable($)
			return id === null ? $ : $.evolve({ busy: "pause" }).run(PauseSource.make({ id, hours }))
		},
		ClickedResume: ($) => {
			const id = writable($)
			return id === null ? $ : $.evolve({ busy: "resume" }).run(ResumeSourceDetail.make({ id }))
		},
		ClickedRollToken: ($) => $.evolve({ rollOpen: true }),
		// A pending dialog ignores Escape and Cancel.
		ClosedRollDialog: ($) => ($.model.busy === "roll" ? $ : $.evolve({ rollOpen: false })),
		ConfirmedRoll: ($) => {
			const id = writable($)
			return id === null ? $ : $.evolve({ busy: "roll" }).run(RollSourceToken.make({ id }))
		},
		ClickedDelete: clickedDelete,
		ClosedDeleteDialog: ($) => ($.model.busy === "delete" ? $ : $.evolve({ deleteOpen: false })),
		ConfirmedDelete: ($) => {
			const id = writable($)
			return id === null ? $ : $.evolve({ busy: "delete" }).run(DeleteSource.make({ id }))
		},
		ClickedPauseUntilResumed: ($) => {
			const id = writable($)
			return id === null
				? $
				: $.evolve({ deleteOpen: false, busy: "pause" }).run(PauseSource.make({ id, hours: null }))
		},
		CompletedPause: ($, { failure }) =>
			$.evolve({ busy: null }).run(
				failure === null
					? toast("success", "Source paused. Takes effect within a minute.")
					: toast("error", "Couldn't pause source", failure.message),
			),
		CompletedResume: ($, { failure }) =>
			$.evolve({ busy: null }).run(
				failure === null
					? toast("success", RESUME_COPY.success)
					: toast("error", RESUME_COPY.error, failure.message),
			),
		CompletedRoll: ($, { rolled, failure }) =>
			rolled === null
				? $.evolve({ busy: null, rollOpen: false }).run(
						toast("error", "Couldn't roll token", failure?.message ?? ""),
					)
				: $.evolve({
						busy: null,
						rollOpen: false,
						revealed: { sourceId: rolled.id, secret: rolled.secret },
					}),
		CompletedDelete: ($, { failure }) =>
			failure !== null
				? $.evolve({ busy: null }).run(toast("error", "Couldn't delete source", failure.message))
				: $.evolve({ busy: null, deleteOpen: false }).run(
						Navigate.make({
							url: SOURCES_HREF,
							isReplace: false,
							toast: { type: "success", title: "Source deleted", description: "" },
						}),
					),
		GotConnectionEvent: ($, { event }) =>
			ConnectionEvent.match(event, {
				// The re-read can be newer than the page clock: read it again so "ago" stays in the past.
				Wrote: () => $.run(ReadDetailClock.make({}), RetrySource.make({})),
				Gone: ({ url, toast: title }) =>
					$.run(
						Navigate.make({
							url,
							isReplace: true,
							...(title !== null && { toast: { type: "success", title, description: "" } }),
						}),
						RetrySource.make({}),
					),
				OpenedRemoval: () => $.evolve({ removing: false }),
			}),
		ClickedRetry: ($) => $.run(RetrySource.make({})),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf($.props, sourceOf($)?.name ?? null))],
	view: (h, model) => SourceDetailView(h, model, h.props, h.queries),
}

export const SourceDetailPageNoDeps = SourceDetailDef.make(sourceDetailImpl)

export const SourceDetailPage = SourceDetailPageNoDeps.pipe(
	Component.provide([
		ListSources.layer,
		ReadSessionGrants.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		...detailCommandLayers,
		...settingsTabLayers,
		...integrationQueryLayers,
		RetryStatuses.layer,
		ConnectWindow.layer,
		DisconnectIntegration.layer,
		CompleteOAuthReturn.layer,
		TrackIntegration.layer,
		SelectGithubInstallation.layer,
		...providerCardLayers,
		...appRequestsLayer,
	]),
)
