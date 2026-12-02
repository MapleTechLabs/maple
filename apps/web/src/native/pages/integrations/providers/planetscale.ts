// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * PlanetScale's card on `/integrations?integration=planetscale`, as `page/infra-integrations/planetscale/integration`:
 * the bound organization, Edit data (organization and branch globs), webhook health, the feature
 * switches, and the watch that re-reads the status until the first branch metrics land.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Clock, Stream, String as Str } from "effect"
import { completedSwitches, toggledSwitches } from "../../../../page/integrations/feature-switches"
import {
	isAwaitingFirstMetrics,
	parsePatternList,
	type PlanetscaleFeatureFlag,
	savedPlanetscaleFeatures,
} from "../../../../page/infra-integrations/planetscale/integration/planetscale"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { ShowToast } from "../../../app-requests"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import { type ProviderCardEvent, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	initPlanetscaleCard,
	PlanetscaleCardMessage as Msg,
	PlanetscaleCardModel,
	PlanetscaleOrganizations,
	SavePlanetscaleFeatures,
	SelectPlanetscaleOrganization,
	SetPlanetscaleMetricsToken,
	type TokenField,
} from "./planetscale-model"
import { flowPickerOf, planetscaleFlowSpec } from "./planetscale-flow"
import { PlanetscaleFlowView } from "./planetscale-flow-view"
import { reportFlow } from "../../sources/connect/flow"
import { isWatchExpired } from "./planetscale-parts"
import { planetscaleCardView } from "./planetscale-view"

export { PlanetscaleCardMessage } from "./planetscale-model"

/** The grant is stored: bound to an organization, or waiting for one. */
const isAuthorized = (status: V2PlanetScaleIntegration | null) =>
	status !== null && (status.connected || status.pending_org_selection)

export const PlanetscaleCardDef = Html.component({
	name: "PlanetscaleCard",
	props: ProviderCardProps,
	model: PlanetscaleCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: PlanetscaleStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		databases: { query: PlanetscaleDatabases, args: ({ props }) => ({ orgId: props.orgId }) },
		// Once authorized, as the Foldkit card read them for Edit data.
		organizations: {
			query: PlanetscaleOrganizations,
			args: ({ props, queries }) =>
				isAuthorized(successOf(keyedOf(queries.status).data)) ? { orgId: props.orgId } : undefined,
		},
	},
})

type Impl = Parameters<typeof PlanetscaleCardDef.make>[0]
type Queries = Parameters<Parameters<typeof PlanetscaleCardDef.view>[0]>[0]["queries"]

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data)

const databasesOf = (queries: Queries) => successOf(keyedOf(queries.databases).data) ?? null

const canManage = (props: ProviderCardProps) => Policy.can(props.grants, "integrations:manage")

/** The card's clock: its own once the watch read one, else the page's. */
const nowOf = (model: PlanetscaleCardModel, props: ProviderCardProps) => model.clockMs ?? props.nowMs

const reread = RetryStatuses.make({ names: ["planetscale"] })

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const saveFeatures = (flag: typeof PlanetscaleFeatureFlag.Type, enabled: boolean) =>
	SavePlanetscaleFeatures.make({ flag, enabled }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedFeatures({ failure: null }),
			onFailure: (failure) => Msg.CompletedFeatures({ failure }),
		}),
		Command.afterRefetch("10 seconds"),
	)

const fieldOf = (field: "include" | "exclude") =>
	field === "include" ? ("includeBranches" as const) : ("excludeBranches" as const)

const tokenFieldOf = (field: TokenField) => (field === "id" ? ("tokenId" as const) : ("tokenSecret" as const))

type Step = Parameters<Extract<Impl["update"], { readonly SubmittedToken: unknown }>["SubmittedToken"]>[0]

/** The picker the update starts from: on `/sources/new`, the saved binding until the picker took it. */
const pickerModel = ($: Step): PlanetscaleCardModel =>
	$.props.flow === undefined ? $.model : flowPickerOf($.model, statusOf($.queries))

const setToken = (tokenId: string, tokenSecret: string) =>
	SetPlanetscaleMetricsToken.make({ tokenId, tokenSecret }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedToken({ failure: null }),
			onFailure: (failure) => Msg.CompletedToken({ failure }),
		}),
	)

const update: Impl["update"] = {
	// Seeded with the saved binding each time it opens.
	ClickedEditData: ($) => {
		const status = statusOf($.queries)
		return $.evolve({
			isPickerOpen: true,
			selectedOrg: status?.organization ?? null,
			includeBranches: Field.init(Arr.join(status?.scrape_target?.include_branches ?? [], ", ")),
			excludeBranches: Field.init(Arr.join(status?.scrape_target?.exclude_branches ?? [], ", ")),
			isPickerSeeded: true,
		})
	},
	ClosedPicker: ($) => ($.model.isSelecting ? $ : $.evolve({ isPickerOpen: false })),
	SelectedOrganization: ($, { name }) =>
		$.evolve({ ...pickerModel($), isPickerSeeded: true, selectedOrg: name }),
	ChangedBranches: ($, { field, value }) => {
		const model = pickerModel($)
		return $.evolve({
			...model,
			isPickerSeeded: true,
			[fieldOf(field)]: Field.changedValue(model[fieldOf(field)], value),
		})
	},
	FocusedBranches: ($, { field }) => {
		const model = pickerModel($)
		return $.evolve({
			...model,
			isPickerSeeded: true,
			[fieldOf(field)]: Field.focusedControl(model[fieldOf(field)]),
		})
	},
	BlurredBranches: ($, { field }) => {
		const model = pickerModel($)
		return $.evolve({
			...model,
			isPickerSeeded: true,
			[fieldOf(field)]: Field.blurredControl(model[fieldOf(field)]),
		})
	},
	SubmittedOrganization: ($) => {
		const model = pickerModel($)
		const organization = model.selectedOrg
		if (organization === null || model.isSelecting || !canManage($.props)) return $
		return $.evolve({ ...model, isPickerSeeded: true, isSelecting: true }).run(
			SelectPlanetscaleOrganization.make({
				organization,
				includeBranches: parsePatternList(model.includeBranches.value),
				excludeBranches: parsePatternList(model.excludeBranches.value),
			}).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedSelectOrganization({ organization, failure: null }),
					onFailure: (failure) => Msg.CompletedSelectOrganization({ organization, failure }),
				}),
			),
		)
	},
	// A new binding gets its own full watch window; the status, inventory and list re-read.
	CompletedSelectOrganization: ($, { organization, failure }) =>
		failure !== null
			? $.evolve({ isSelecting: false }).run(
					toast("error", "Couldn't connect PlanetScale organization", failure.message),
				)
			: $.evolve({ isSelecting: false, isPickerOpen: false, watchStartedAt: null }).run(
					toast("success", `PlanetScale organization ${organization} connected`),
				),
	// The first read only opens the window; every later one re-reads the status.
	TickedWatch: ($, { nowMs, isFirst }) => {
		const watchStartedAt = $.model.watchStartedAt ?? nowMs
		return isFirst
			? $.evolve({ watchStartedAt })
			: $.evolve({ watchStartedAt, clockMs: nowMs }).run(reread)
	},
	ClickedCheckAgain: ($) => $.evolve({ watchStartedAt: null, clockMs: null }).run(reread),
	Connected: ($, { version }) =>
		version <= $.model.seenConnects ? $ : $.evolve({ seenConnects: version, watchStartedAt: null }),
	// A switch flips on screen at once and saves; a second toggle waits for the first save.
	ToggledFeature: ($, { flag }) => {
		if (!canManage($.props)) return $
		const saved = savedPlanetscaleFeatures(statusOf($.queries))
		const step = toggledSwitches($.model.features, saved, (switches) => ({
			...switches,
			[flag]: !switches[flag],
		}))
		const next = $.evolve({ features: step.state })
		return step.save === null ? next : next.run(saveFeatures(flag, step.save[flag]))
	},
	// The re-read already landed: a success drops the draft, a failure puts the switch back too.
	CompletedFeatures: ($, { failure }) =>
		$.evolve({
			features: (features) => ({
				...completedSwitches(features, failure?.message ?? null),
				draft: null,
			}),
		}),
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "planetscale" })),
	SelectedMetricsMethod: ($, { method }) => $.evolve({ metricsMethod: method, tokenError: null }),
	ChangedToken: ($, { field, value }) =>
		$.evolve({ [tokenFieldOf(field)]: Field.changedValue($.model[tokenFieldOf(field)], value) }),
	FocusedToken: ($, { field }) =>
		$.evolve({ [tokenFieldOf(field)]: Field.focusedControl($.model[tokenFieldOf(field)]) }),
	BlurredToken: ($, { field }) =>
		$.evolve({ [tokenFieldOf(field)]: Field.blurredControl($.model[tokenFieldOf(field)]) }),
	SubmittedToken: ($) => {
		const tokenId = Str.trim($.model.tokenId.value)
		const tokenSecret = Str.trim($.model.tokenSecret.value)
		if ($.model.isSavingToken || tokenId === "" || tokenSecret === "" || !canManage($.props)) return $
		return $.evolve({ isSavingToken: true, tokenError: null }).run(setToken(tokenId, tokenSecret))
	},
	// PlanetScale checks the token before Maple stores it, so a failure saved nothing.
	CompletedToken: ($, { failure }) =>
		failure !== null
			? $.evolve({ isSavingToken: false, tokenError: failure.message })
			: $.evolve({
					isSavingToken: false,
					tokenError: null,
					isReplacingToken: false,
					tokenId: Field.init(),
					tokenSecret: Field.init(),
					watchStartedAt: null,
				}),
	ClickedReplaceToken: ($) => $.evolve({ isReplacingToken: !$.model.isReplacingToken }),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}

/** A clock read now, then every 5 s for two minutes, then every minute. */
export const watchTicks: Stream.Stream<Msg> = Stream.concat(
	Stream.fromEffect(Clock.currentTimeMillis).pipe(
		Stream.map((nowMs) => Msg.TickedWatch({ nowMs, isFirst: true })),
	),
	Stream.concat(
		Stream.tick("5 seconds").pipe(Stream.drop(1), Stream.take(24)),
		Stream.tick("1 minute").pipe(Stream.drop(1)),
	).pipe(
		Stream.mapEffect(() => Clock.currentTimeMillis),
		Stream.map((nowMs) => Msg.TickedWatch({ nowMs, isFirst: false })),
	),
)

export const planetscaleCardImpl: Impl = {
	init: ($) => $.set(initPlanetscaleCard($.props.connectedVersion)),
	update,
	subscriptions: ($) => {
		const nowMs = nowOf($.model, $.props)
		const isWatching =
			isAwaitingFirstMetrics(statusOf($.queries), nowMs) && !isWatchExpired($.model, nowMs)
		return [
			Subscription.make("planetscale-watch", isWatching, (active) =>
				active ? watchTicks : Stream.empty,
			),
			Subscription.make("planetscale-connected", $.props.connectedVersion, (version) =>
				version > 0 ? Stream.make(Msg.Connected({ version })) : Stream.empty,
			),
			reportFlow(
				$.props.flow === undefined
					? null
					: planetscaleFlowSpec({
							model: $.model,
							status: statusOf($.queries),
							databases: databasesOf($.queries),
							isStarting: $.props.isStarting,
							nowMs,
						}),
				(spec) => Msg.ReportedFlow({ spec }),
			),
		]
	},
	view: (h, model) =>
		h.props.flow !== undefined
			? PlanetscaleFlowView(h, {
					stage: h.props.flow.stage,
					props: h.props,
					model,
					status: statusOf(h.queries),
					databases: databasesOf(h.queries),
					organizations: keyedOf(h.queries.organizations),
					nowMs: nowOf(model, h.props),
				})
			: planetscaleCardView(h, {
					props: h.props,
					model,
					nowMs: nowOf(model, h.props),
					status: keyedOf(h.queries.status),
					databases: databasesOf(h.queries),
					organizations: keyedOf(h.queries.organizations),
				}),
}

export const PlanetscaleCard = PlanetscaleCardDef.make(planetscaleCardImpl)

export const mountPlanetscaleCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => PlanetscaleCard(h, { key: "planetscale-card", props, onEmit: onEvent })
