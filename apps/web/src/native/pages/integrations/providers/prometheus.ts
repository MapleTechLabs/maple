// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Prometheus and WarpStream's card on `/integrations?integration=<id>`, as `page/integrations`'
 * scrape-target module: the target list (re-read every 30 s), a selected target's checks (every
 * 10 s), probes, the enable switch, the edit dialog and the delete confirmation. `focusId` shows one
 * source's own target alone, as `/sources/$id` does.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ScrapeTargetId } from "@maple/domain/http"
import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Option, Schema, Stream } from "effect"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { ShowToast } from "../../../app-requests"
import { ScrapeTargets } from "../../../queries/integrations"
import { ProviderCardEvents, type ProviderCardEvent, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	DeleteScrapeTarget,
	formOfTarget,
	initPrometheusCard,
	payloadOf,
	PrometheusCardMessage as Msg,
	PrometheusCardModel,
	ProbeScrapeTarget,
	RefreshScrapeChecks,
	SaveScrapeTarget,
	ScrapeTargetChecks,
	ToggleScrapeTarget,
	withDefaultName,
} from "./prometheus-model"
import { prometheusCardView } from "./prometheus-view"
import { prometheusFlowSpec } from "./prometheus-flow"
import { PrometheusFlowView } from "./prometheus-flow-view"
import { reportFlow } from "../../sources/connect/flow"
import * as AsyncData from "@maple/views/data/async-data"

export { PrometheusCardMessage } from "./prometheus-model"

export const PrometheusCardProps = Schema.Struct({
	...ProviderCardProps.fields,
	/** A source's own target (`/sources/$id`), shown alone instead of the whole list. */
	focusId: Schema.NullOr(Schema.String),
	/** The source page opens its target as it mounts, so its scheduled checks show without a click. */
	opensFocus: Schema.optionalKey(Schema.Boolean),
})
export type PrometheusCardProps = typeof PrometheusCardProps.Type

export const PrometheusCardDef = Html.component({
	name: "PrometheusCard",
	props: PrometheusCardProps,
	model: PrometheusCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		targets: { query: ScrapeTargets, args: ({ props }) => ({ orgId: props.orgId }) },
		checks: {
			query: ScrapeTargetChecks,
			args: ({ props, model }) =>
				model.selectedId === null ? undefined : { orgId: props.orgId, id: model.selectedId },
		},
	},
})

type Impl = Parameters<typeof PrometheusCardDef.make>[0]
export type PrometheusQueries = Parameters<Parameters<typeof PrometheusCardDef.view>[0]>[0]["queries"]

/** The prometheus targets, as the list read answered them. */
export const targetsOf = (queries: PrometheusQueries): ReadonlyArray<V2ScrapeTarget> =>
	Arr.filter(
		successOf(keyedOf(queries.targets).data) ?? [],
		(target) => target.target_type === "prometheus",
	)

const targetOf = (queries: PrometheusQueries, id: ScrapeTargetId) =>
	Option.getOrUndefined(Arr.findFirst(targetsOf(queries), (target) => target.id === id))

const without = (ids: ReadonlyArray<ScrapeTargetId>, id: ScrapeTargetId) =>
	Arr.filter(ids, (entry) => entry !== id)

const canManage = (props: PrometheusCardProps) => Policy.can(props.grants, "scrape_targets:manage")

const reread = RetryStatuses.make({ names: ["scrapeTargets"] })

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const probe = (id: ScrapeTargetId) =>
	ProbeScrapeTarget.make({ id }).pipe(
		Command.match({
			onSuccess: ({ success, error }) => Msg.CompletedProbe({ id, failure: null, success, error }),
			onFailure: (failure) => Msg.CompletedProbe({ id, failure, success: false, error: null }),
		}),
	)

type Step = Parameters<
	Extract<Impl["update"], { readonly ClickedEditTarget: unknown }>["ClickedEditTarget"]
>[0]

/** Opens the edit dialog on the target's saved values (its credentials stay blank). */
const editTarget = ($: Step, id: ScrapeTargetId) => {
	const target = targetOf($.queries, id)
	if (target === undefined || target.managed_by !== null || !canManage($.props)) return $
	return $.evolve({
		isFormOpen: true,
		editingId: id,
		form: formOfTarget(target),
	})
}

const deleteTarget = ($: Step, id: ScrapeTargetId) => {
	const target = targetOf($.queries, id)
	if (target === undefined || target.managed_by !== null || !canManage($.props)) return $
	return $.evolve({ isDeleteOpen: true, deleteId: id })
}

const update: Impl["update"] = {
	ClickedTarget: ($, { id }) => $.evolve({ selectedId: id }),
	TickedTargetsRefresh: ($) => $.run(reread),
	TickedChecksRefresh: ($) => ($.model.selectedId === null ? $ : $.run(RefreshScrapeChecks.make({}))),
	ClickedProbe: ($, { id }) =>
		$.model.probing.includes(id) || !canManage($.props)
			? $
			: $.evolve({ probing: [...$.model.probing, id] }).run(probe(id)),
	// The verdict toast, after the list re-read the probe changed.
	CompletedProbe: ($, { id, failure, success, error }) => {
		const outcome = failure === null ? { success, error } : { success: false, error: failure.message }
		const settled = $.evolve({
			probing: without($.model.probing, id),
			probes: { ...$.model.probes, [id]: outcome },
		})
		if (failure !== null) return settled.run(toast("error", "Couldn't test connection", failure.message))
		return settled.run(
			reread,
			success
				? toast("success", "Connection successful")
				: toast("error", "Connection failed", error ?? ""),
		)
	},
	ClickedToggleTarget: ($, { id }) => {
		const target = targetOf($.queries, id)
		if (target === undefined || $.model.toggling.includes(id) || !canManage($.props)) return $
		return $.evolve({ toggling: [...$.model.toggling, id] }).run(
			ToggleScrapeTarget.make({ id, enabled: !target.enabled }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedToggle({ id, failure: null }),
					onFailure: (failure) => Msg.CompletedToggle({ id, failure }),
				}),
			),
		)
	},
	CompletedToggle: ($, { id, failure }) => {
		const settled = $.evolve({ toggling: without($.model.toggling, id) })
		return failure === null
			? settled.run(reread).emit(ProviderCardEvents.WroteSource())
			: settled.run(toast("error", "Couldn't update scrape target", failure.message))
	},
	ClickedEditTarget: ($, { id }) => editTarget($, id),
	ClickedDeleteTarget: ($, { id }) => deleteTarget($, id),
	PickedTargetAction: ($, { id, value }) =>
		value === "edit" ? editTarget($, id) : value === "delete" ? deleteTarget($, id) : $,
	// Escape, Cancel and the backdrop are ignored while the save is out.
	ClosedForm: ($) => ($.model.isSaving ? $ : $.evolve({ isFormOpen: false })),
	ChangedField: ($, { field, value }) =>
		$.evolve({ form: (form) => ({ ...form, [field]: Field.changedValue(form[field], value) }) }),
	FocusedField: ($, { field }) =>
		$.evolve({ form: (form) => ({ ...form, [field]: Field.focusedControl(form[field]) }) }),
	BlurredField: ($, { field }) =>
		$.evolve({ form: (form) => ({ ...form, [field]: Field.blurredControl(form[field]) }) }),
	// Picking an auth type clears every credential field.
	PickedAuthType: ($, { value }) =>
		$.evolve({
			form: (form) => ({
				...form,
				authType: value === "bearer" || value === "basic" ? value : "none",
				token: Field.init(),
				username: Field.init(),
				password: Field.init(),
			}),
		}),
	SubmittedTargetForm: ($) => {
		const form = withDefaultName($.model.form)
		const payload = payloadOf(form)
		if ($.model.isSaving || payload === null || !canManage($.props)) return $
		const editingId = $.model.editingId
		return $.evolve({ isSaving: true, form }).run(
			SaveScrapeTarget.make({ editingId, payload }).pipe(
				Command.match({
					onSuccess: (id) => Msg.CompletedSave({ isEdit: editingId !== null, id, failure: null }),
					onFailure: (failure) =>
						Msg.CompletedSave({ isEdit: editingId !== null, id: null, failure }),
				}),
			),
		)
	},
	CompletedSave: ($, { isEdit, id, failure }) => {
		if (failure !== null)
			return $.evolve({ isSaving: false }).run(
				toast(
					"error",
					isEdit ? "Couldn't update scrape target" : "Couldn't create scrape target",
					failure.message,
				),
			)
		// Every save is probed; a new target becomes the selected one and the one being edited.
		const probes = id === null || $.model.probing.includes(id) ? [] : [id]
		return $.evolve({
			isSaving: false,
			isFormOpen: false,
			...(!isEdit && id !== null && { selectedId: id, editingId: id }),
			probing: [...$.model.probing, ...probes],
		})
			.run(
				toast("success", isEdit ? "Scrape target updated" : "Scrape target created"),
				reread,
				...Arr.map(probes, probe),
			)
			.emit(isEdit ? ProviderCardEvents.WroteSource() : ProviderCardEvents.AddedTarget())
	},
	ClosedDelete: ($) => ($.model.isDeleting ? $ : $.evolve({ isDeleteOpen: false })),
	ConfirmedTargetDelete: ($) => {
		const id = $.model.deleteId
		if (id === null || $.model.isDeleting || !canManage($.props)) return $
		return $.evolve({ isDeleting: true }).run(
			DeleteScrapeTarget.make({ id }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedTargetDelete({ id, failure: null }),
					onFailure: (failure) => Msg.CompletedTargetDelete({ id, failure }),
				}),
			),
		)
	},
	CompletedTargetDelete: ($, { id, failure }) =>
		failure !== null
			? $.evolve({ isDeleting: false }).run(
					toast("error", "Couldn't delete scrape target", failure.message),
				)
			: $.evolve({
					isDeleting: false,
					isDeleteOpen: false,
					deleteId: null,
					selectedId: $.model.selectedId === id ? null : $.model.selectedId,
				})
					.run(toast("success", "Scrape target deleted"), reread)
					.emit(
						id === $.props.focusId
							? ProviderCardEvents.RemovedFocus()
							: ProviderCardEvents.WroteSource(),
					),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "scrapeTargets" })),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}

/** A tick every `every`, while `key` is not empty; a new key starts the wait over. */
const every = (name: string, period: "30 seconds" | "10 seconds", key: string, message: Msg) =>
	Subscription.make(name, key, (current) =>
		current === ""
			? Stream.empty
			: Stream.tick(period).pipe(
					Stream.drop(1),
					Stream.map(() => message),
				),
	)

const decodeTargetId = Schema.decodeUnknownOption(ScrapeTargetId)

/** The selected target's newest scheduled check, once its checks read answered. */
const latestOf = (queries: PrometheusQueries) => {
	const data = keyedOf(queries.checks).data
	return AsyncData.isSuccess(data) || AsyncData.isRefreshing(data) ? (data.data[0] ?? null) : null
}

const scrapeIntegrationOf = (props: PrometheusCardProps) =>
	props.integration === "warpstream" ? "warpstream" : "prometheus"

/** Where the connect flow stands, while the card draws it (`flow` props). */
export const prometheusSpecOf = (
	props: PrometheusCardProps,
	model: PrometheusCardModel,
	queries: PrometheusQueries,
) =>
	props.flow === undefined
		? null
		: prometheusFlowSpec({
				integration: scrapeIntegrationOf(props),
				model,
				targets: targetsOf(queries),
				latest: latestOf(queries),
				hasAddedTarget: props.flow.hasAddedTarget,
			})

export const prometheusCardImpl: Impl = {
	init: ($) =>
		$.set({
			...initPrometheusCard(),
			selectedId:
				$.props.opensFocus === true && $.props.focusId !== null
					? Option.getOrNull(decodeTargetId($.props.focusId))
					: null,
		}),
	update,
	subscriptions: ($) => [
		every("scrape-targets-refresh", "30 seconds", "on", Msg.TickedTargetsRefresh()),
		every("scrape-checks-refresh", "10 seconds", $.model.selectedId ?? "", Msg.TickedChecksRefresh()),
		reportFlow(prometheusSpecOf($.props, $.model, $.queries), (spec) => Msg.ReportedFlow({ spec })),
	],
	view: (h, model) =>
		h.props.flow === undefined
			? prometheusCardView(h, h.props, model, h.queries)
			: PrometheusFlowView(h, {
					integration: scrapeIntegrationOf(h.props),
					stage: h.props.flow.stage,
					model,
					targets: targetsOf(h.queries),
					latest: latestOf(h.queries),
					nowMs: h.props.nowMs,
					timeZone: h.props.timeZone,
				}),
}

export const PrometheusCard = PrometheusCardDef.make(prometheusCardImpl)

/** The card on `/integrations`, every target listed. */
export const mountPrometheusCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => PrometheusCard(h, { key: "prometheus-card", props: { ...props, focusId: null }, onEmit: onEvent })

/** One source's target alone, for `/sources/$id`. */
export const mountScrapeTargetCard = <M>(
	h: Html.H<M>,
	props: PrometheusCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => PrometheusCard(h, { key: `scrape-target-${props.focusId ?? ""}`, props, onEmit: onEvent })
