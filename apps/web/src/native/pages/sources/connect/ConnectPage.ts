// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sources/new` (Effect UI): pick a source, then name it and copy its token on one page, or walk a
 * data integration's steps. One instance per route: `?platform=` or `?integration=` mounts it anew.
 */
import { Component, Subscription } from "@effect/ui"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Stream, String as Str } from "effect"
import { defaultSourceName, platformMeta } from "../../../../page/sources/kit/platforms"
import * as Rules from "../../../../page/sources/kit/rules"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { Outbox } from "../../../outbox"
import { ReadIntegrationsClock } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListSources } from "../../../queries/sources"
import { connectCardLayers } from "./card-layers"
import { RetrySources } from "../list-messages"
import * as Edit from "../rules-edit"
import { ConnectDef, type ConnectProps, ConnectEvents, integrationOf, isReceiving, platformOf } from "./def"
import { canContinue, nextStage, previousStage } from "./flow"
import {
	ConnectMessage as Msg,
	CreateSource,
	POLL_SECONDS,
	PollCreatedSource,
	ReadCreatedSource,
	ScrollFlowToTop,
} from "./messages"
import { integrationMeta } from "./PickerView"
import { DrawerView } from "./DrawerView"
import { ConnectView } from "./view"

type Impl = Parameters<typeof ConnectDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ChangedName: unknown }>["ChangedName"]>[0]

const SOURCES_NEW = hrefOf(AppRoute.SourcesNew({ search: {} }))
const navigate = (url: string) => Navigate.make({ url, isReplace: false })

/** Leaving the flow: the page goes back to the picker, the drawer's host closes it. */
const exited = ($: Step) =>
	$.props.host === "drawer" ? $.emit(ConnectEvents.Exited()) : $.run(navigate(SOURCES_NEW))

/** An event only onboarding's drawer listens for: the page sends it nowhere. */
const forDrawer = (props: ConnectProps, event: ConnectEvents): ReadonlyArray<ConnectEvents> =>
	props.host === "drawer" ? [event] : []

const rules = ($: Step, edit: (model: Rules.Model) => Rules.Model) => $.evolve({ rules: edit($.model.rules) })

const submit = ($: Step) => {
	const outcome = Rules.rulesOutcome($.model.rules)
	const name = Str.trim($.model.name)
	const platform = platformOf($.props)
	if (
		platform === null ||
		$.model.created !== null ||
		$.model.isSaving ||
		name.length === 0 ||
		!outcome.valid
	)
		return $
	return $.evolve({ isSaving: true }).run(
		CreateSource.make({ name, platform, rules: outcome.payload, expiry: $.model.rules.expiry }),
	)
}

export const breadcrumbsOf = (props: ConnectProps) => {
	const platform = platformOf(props)
	const integration = integrationOf(props)
	return [
		{ label: "Sources", href: hrefOf(AppRoute.Sources({ search: {} })) },
		{
			label:
				platform !== null
					? platformMeta(platform).label
					: integration !== null
						? integrationMeta(integration).label
						: "Connect source",
		},
	]
}

export const connectImpl = {
	init: ($) => {
		const platform = platformOf($.props)
		return $.set({
			search: "",
			name: platform === null ? "" : defaultSourceName(platform),
			isAdvancedOpen: false,
			rules: Rules.init(null, $.props.context.hasProfiling),
			isSaving: false,
			created: null,
			spec: null,
			stage: "connect",
			hasAddedTarget: false,
		}).run(ScrollFlowToTop.make({}))
	},
	update: {
		ChangedSearch: ($, { value }) => $.evolve({ search: value }),
		ClickedPushPlatform: ($, { platform }) =>
			$.run(navigate(hrefOf(AppRoute.SourcesNew({ search: { platform } })))),
		ClickedIntegration: ($, { integration }) =>
			$.run(navigate(hrefOf(AppRoute.SourcesNew({ search: { integration } })))),
		ChangedName: ($, { value }) => $.evolve({ name: value }),
		ToggledAdvanced: ($) => $.evolve({ isAdvancedOpen: !$.model.isAdvancedOpen }),
		ToggledSignal: ($, { signal }) => rules($, (model) => Edit.toggleSignal(model, signal)),
		ChangedRateLimit: ($, { value }) => rules($, (model) => Edit.setRateLimit(model, value)),
		ChangedAttribute: ($, { rowId, field, value }) =>
			rules($, (model) => Edit.setAttribute(model, rowId, field, value)),
		PickedMode: ($, { rowId, value }) => rules($, (model) => Edit.setMode(model, rowId, value)),
		ClickedRemoveAttribute: ($, { rowId }) => rules($, (model) => Edit.removeAttribute(model, rowId)),
		ClickedAddAttribute: ($) => rules($, Edit.addAttribute),
		PickedExpiry: ($, { value }) => rules($, (model) => Edit.setExpiry(model, value)),
		ArrowedToggle: ($, { label, index }) => $.run(focusToggleGroupItem(label, index, Msg.Noop())),
		Noop: ($) => $,
		SubmittedForm: submit,
		CompletedCreate: ($, { created, failure }) =>
			created === null
				? $.evolve({ isSaving: false }).run(
						ShowToast.make({
							type: "error",
							title: "Couldn't create source",
							description: failure?.message ?? "",
						}),
					)
				: $.evolve({ isSaving: false, created })
						.run(ScrollFlowToTop.make({}))
						.emit(...forDrawer($.props, ConnectEvents.Created())),
		ClickedBack: exited,
		ClickedDone: exited,
		ClickedContinue: ($) => {
			const spec = $.model.spec
			const next = spec === null ? null : nextStage(spec, $.model.stage)
			return spec === null || next === null || !canContinue(spec, $.model.stage)
				? $
				: $.evolve({ stage: next }).run(ScrollFlowToTop.make({}))
		},
		ClickedStepBack: ($) => {
			const spec = $.model.spec
			const previous = spec === null ? null : previousStage(spec, $.model.stage)
			return previous === null ? exited($) : $.evolve({ stage: previous }).run(ScrollFlowToTop.make({}))
		},
		// A connect just finished: its source is new, so read the list again.
		ReportedFlow: ($, { spec }) => {
			const wasConnected = ($.model.spec?.connected ?? null) !== null
			const next = $.evolve({ spec })
			return !wasConnected && spec.connected !== null
				? next
						.run(RetrySources.make({ usage: false }))
						.emit(...forDrawer($.props, ConnectEvents.Connected()))
				: next
		},
		WroteSource: ($, { added }) =>
			$.evolve({
				hasAddedTarget: (added && integrationOf($.props) === "warpstream") || $.model.hasAddedTarget,
			}).run(RetrySources.make({ usage: false })),
		TickedPoll: ($) => $.run(PollCreatedSource.make({})),
	},
	subscriptions: ($) => {
		const isPolling = $.model.created !== null && !isReceiving($.model, $.queries)
		return [
			// The drawer sits over onboarding, outside the shell: no trail to report.
			$.props.host !== "drawer" && reportBreadcrumbs(breadcrumbsOf($.props)),
			// Polls on while nothing has arrived, success or failure.
			Subscription.make("first-data-poll", isPolling, (active) =>
				active
					? Stream.tick(`${POLL_SECONDS} seconds`).pipe(
							Stream.drop(1),
							Stream.map(() => Msg.TickedPoll()),
						)
					: Stream.empty,
			),
		]
	},
	view: (h, model) =>
		h.props.host === "drawer"
			? DrawerView(h, h.props, model, h.queries)
			: ConnectView(h, h.props, model, h.queries),
} satisfies Impl

export const ConnectPageNoDeps = ConnectDef.make(connectImpl)

/** Every layer the page and the flows it mounts need, except the app requests. */
export const connectLayers = [
	ReadSessionGrants.layer,
	ListSources.layer,
	ReadCreatedSource.layer,
	ReadIntegrationsClock.layer,
	CreateSource.layer,
	PollCreatedSource.layer,
	RetrySources.layer,
	...connectCardLayers,
] as const

/**
 * The flow for onboarding's drawer: its reads and writes come from the host (the root, a lab, a test),
 * and it reports nothing to a shell, which onboarding has none of.
 */
export const ConnectDrawerFlow = ConnectPageNoDeps.pipe(Component.provide([Outbox.silent]))

export const ConnectPage = ConnectPageNoDeps.pipe(Component.provide([...connectLayers, ...appRequestsLayer]))
