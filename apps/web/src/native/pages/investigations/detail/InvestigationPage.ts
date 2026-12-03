// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/investigations/$id`: one investigation, live. An investigation is one agent turn ending in
 * `submit_diagnosis`; this page reads it, resolves or restarts it, and hosts its thread.
 */
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { InvestigationSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { chatCommandLayers } from "../conversation/chat-commands"
import { tabOf, signalServiceOf, signalWindowOf } from "./derive"
import {
	InvestigationMessage as Msg,
	ReadHandoff,
	ReadInvestigationClock,
	ResolveInvestigation,
	RestartInvestigation,
	RetryEscalation,
} from "./messages"
import {
	HandoffRepo,
	InvestigationEscalation,
	InvestigationSync,
	KnownServices,
	SignalLogs,
	SignalTraces,
} from "./queries"
import {
	CHAT_CHART_TOKENS,
	decodeId,
	ENTRY_MODEL,
	InvestigationModel,
	investigationOf,
	syncOf,
	wantsKnownServices,
} from "./state"
import { investigationSubscriptions, investigationUpdate } from "./update"
import { InvestigationPageView } from "./view"

export const InvestigationProps = nativePageProps({ id: Schema.String, search: InvestigationSearch })
export type InvestigationProps = typeof InvestigationProps.Type

type Args = Readonly<{ props: InvestigationProps; model: InvestigationModel }>

const ready = ($: Args & Readonly<{ queries: { sync: Parameters<typeof syncOf>[1] } }>) =>
	investigationOf($.props.id, $.queries.sync)

export const InvestigationDef = Html.component({
	name: "InvestigationPage",
	props: InvestigationProps,
	model: InvestigationModel,
	message: Msg,
	queries: {
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		sync: {
			query: InvestigationSync,
			args: ({ props, model }) =>
				decodeId(props.id)._tag === "None"
					? undefined
					: { orgId: props.context.orgId, id: props.id, attempt: model.syncAttempt },
			onChange: () => Msg.ChangedSync(),
		},
		logs: {
			query: SignalLogs,
			args: ($) => {
				const investigation = ready($)
				if (investigation._tag === "None" || tabOf($.props.search) !== "overview") return undefined
				const window = signalWindowOf(investigation.value)
				const service = signalServiceOf(investigation.value)
				return window === null || service === null
					? undefined
					: {
							orgId: $.props.context.orgId,
							service,
							startTime: window.startTime,
							endTime: window.endTime,
							bucketSeconds: window.bucketSeconds,
						}
			},
		},
		traces: {
			query: SignalTraces,
			args: ($) => {
				const investigation = ready($)
				if (investigation._tag === "None" || tabOf($.props.search) !== "overview") return undefined
				const window = signalWindowOf(investigation.value)
				return window === null || signalServiceOf(investigation.value) === null
					? undefined
					: {
							orgId: $.props.context.orgId,
							startTime: window.startTime,
							endTime: window.endTime,
							namespace: $.props.context.pinnedNamespace,
						}
			},
		},
		escalation: {
			query: InvestigationEscalation,
			args: ($) => {
				const investigation = ready($)
				const tab = tabOf($.props.search)
				if (investigation._tag === "None" || tab === "chat" || tab === "transcript") return undefined
				const subject = investigation.value.subject
				return subject.type === "incident" && subject.issue_id
					? {
							orgId: $.props.context.orgId,
							issueId: subject.issue_id,
							investigationId: investigation.value.id,
						}
					: undefined
			},
		},
		/** Read once a report arrives: nothing shows the handoff before. */
		repo: {
			query: HandoffRepo,
			args: ($) =>
				Option.exists(ready($), (investigation) => investigation.report !== null)
					? { orgId: $.props.context.orgId }
					: undefined,
		},
		knownServices: {
			query: KnownServices,
			args: ($) =>
				wantsKnownServices($.model.chat, ready($)) ? { orgId: $.props.context.orgId } : undefined,
		},
		chartRuntime: {
			query: LoadChartRuntime,
			args: ({ model }) => (model.chat === null ? undefined : {}),
		},
		themeColors: {
			query: ReadThemeColors,
			args: ({ model }) => (model.chat === null ? undefined : { tokens: CHAT_CHART_TOKENS }),
		},
	},
})

export type InvestigationQueries = Parameters<Parameters<typeof InvestigationDef.view>[0]>[0]["queries"]

/** The viewer's grants: every permission without a session, else the session's once it answers. */
export const grantsOf = (props: InvestigationProps, grants: InvestigationQueries["grants"]) =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(grants)
			? (grants.value ?? [])
			: []

const valueOr = <A, E>(result: AsyncResult.AsyncResult<A, E>, fallback: A): A =>
	AsyncResult.isSuccess(result) ? result.value : fallback

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const investigationPageImpl: Parameters<typeof InvestigationDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadInvestigationClock.make({}), ReadHandoff.make({})),
	update: investigationUpdate,
	subscriptions: investigationSubscriptions,
	view: (h, model) =>
		InvestigationPageView(h, {
			model,
			sync: syncOf(h.props.id, h.queries.sync),
			search: h.props.search,
			timeZone: h.props.context.timeZone,
			canDrive: Policy.can(grantsOf(h.props, h.queries.grants), "investigations:run"),
			aiCardGate: h.props.context.aiCardGate,
			logs: h.queries.logs,
			traces: h.queries.traces,
			escalation: h.queries.escalation,
			repo: valueOr(h.queries.repo, null),
			knownServices: valueOr(h.queries.knownServices, []),
			theme: valueOr(h.queries.themeColors, null),
			isChartRuntimeReady: AsyncResult.isSuccess(h.queries.chartRuntime),
		}),
}

export const InvestigationPageNoDeps = InvestigationDef.make(investigationPageImpl)

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const investigationDataLayers = [
	ReadSessionGrants.layer,
	InvestigationSync.layer,
	SignalLogs.layer,
	SignalTraces.layer,
	InvestigationEscalation.layer,
	HandoffRepo.layer,
	KnownServices.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	ResolveInvestigation.layer,
	RestartInvestigation.layer,
	RetryEscalation.layer,
	...chatCommandLayers,
] as const

export const InvestigationPage = InvestigationPageNoDeps.pipe(
	Component.provide([...investigationDataLayers, ...appRequestsLayer]),
)
