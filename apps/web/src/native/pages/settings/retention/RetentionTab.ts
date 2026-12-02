// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Retention tab: how long the organization keeps each signal, and the sources that keep their own. */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { V2RetentionDays, V2RetentionPolicy, V2RetentionUpdateParams } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { RETENTION_SIGNALS, RetentionSignal } from "@maple/domain/retention"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { parsePeriod } from "../../../../page/kit/retention"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { retentionTabView } from "./view"

/** A source that keeps a period of its own, as the tab names and links it. */
export const SourceName = Schema.Struct({ id: Schema.String, name: Schema.String })
export type SourceName = typeof SourceName.Type

/** A save answers with the policy as stored; Retry reads it again. */
export const RetentionTag = Query.Tag("retentionPolicy")

export class ReadRetentionPolicy extends Query.Service<ReadRetentionPolicy>()("maple/ReadRetentionPolicy", {
	args: { orgId: Schema.String },
	success: V2RetentionPolicy,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RetentionTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () => Effect.mapError(client.retention.retrieve(), toLoadFailure),
		),
	)
}

/** The org's sources by id: only names, for the overrides list. */
export class ListRetentionSources extends Query.Service<ListRetentionSources>()(
	"maple/ListRetentionSources",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(SourceName),
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				collectV2Pages((cursor) =>
					client.sources.list({
						query: { limit: 100, ...(cursor !== undefined ? { cursor } : undefined) },
					}),
				).pipe(
					Effect.mapBoth({
						onSuccess: (sources) =>
							Arr.map(sources, (source) => ({ id: source.id, name: source.name })),
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}

export const RetentionTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	timeZone: Schema.String,
	/** The viewer can open Data platform: the own-warehouse notice links there. */
	canOpenDataPlatform: Schema.Boolean,
})
export type RetentionTabProps = typeof RetentionTabProps.Type

export const RetentionTabModel = Schema.Struct({
	/** The periods picked, `null` while the form follows what is stored. */
	edits: Schema.NullOr(V2RetentionDays),
	isSaving: Schema.Boolean,
	/** Read when a period changes, so a "by" date never counts from an unread clock. */
	nowMs: Schema.NullOr(Schema.Number),
})
export type RetentionTabModel = typeof RetentionTabModel.Type

export const RETENTION_TAB_ENTRY: RetentionTabModel = { edits: null, isSaving: false, nowMs: null }

export const RetentionTabMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ChangedPeriod: { signal: RetentionSignal, value: Schema.String },
	ReadClock: { nowMs: Schema.Number },
	ClickedDiscard: {},
	ClickedSave: {},
	SavedRetention: { policy: V2RetentionPolicy },
	FailedSave: { error: Schema.String },
})
export type RetentionTabMessage = typeof RetentionTabMessage.Type
const Msg = RetentionTabMessage

export type RetentionQueries = Readonly<{
	policy: AsyncResult.AsyncResult<V2RetentionPolicy, LoadFailure>
	sources: AsyncResult.AsyncResult<ReadonlyArray<SourceName>, LoadFailure>
}>

export type RetentionCtx = Readonly<{
	model: RetentionTabModel
	props: RetentionTabProps
	queries: RetentionQueries
}>

export const policyOf = (queries: Pick<RetentionQueries, "policy">): V2RetentionPolicy | null =>
	Option.getOrNull(AsyncResult.value(queries.policy))

/** The org's source names, `null` until they load (or when they could not). */
export const sourceNamesOf = (queries: Pick<RetentionQueries, "sources">): ReadonlyArray<SourceName> | null =>
	AsyncResult.isSuccess(queries.sources) ? queries.sources.value : null

/** The viewer may change retention. */
export const canManage = (props: Pick<RetentionTabProps, "grants">): boolean =>
	Policy.can(props.grants, "retention:manage")

/** What the form shows: the picks, else what is stored. */
export const draftOf = (ctx: Pick<RetentionCtx, "model" | "queries">): V2RetentionDays | null =>
	ctx.model.edits ?? policyOf(ctx.queries)?.organization.days ?? null

/** The signals the draft changes from what is stored. */
export const changedSignals = (ctx: Pick<RetentionCtx, "model" | "queries">) => {
	const stored = policyOf(ctx.queries)?.organization.days ?? null
	const draft = ctx.model.edits
	if (stored === null || draft === null) return []
	return Arr.filter(RETENTION_SIGNALS, (signal) => draft[signal] !== stored[signal])
}

/** The PATCH for the changed signals: the default is sent as `null`, so the signal inherits again. */
export const patchOf = (
	policy: V2RetentionPolicy,
	draft: V2RetentionDays,
	changed: ReadonlyArray<RetentionSignal>,
): V2RetentionUpdateParams => {
	const none: V2RetentionUpdateParams = {}
	return Arr.reduce(changed, none, (patch, signal) => {
		const days = draft[signal]
		if (days === policy.defaults[signal]) return { ...patch, [signal]: null }
		return Option.match(parsePeriod(String(days)), {
			onNone: () => patch,
			onSome: (period) => ({ ...patch, [signal]: period }),
		})
	})
}

export class SaveRetention extends Command.Service<SaveRetention>()("retention/Save", {
	args: { orgId: Schema.String, payload: V2RetentionUpdateParams },
	success: Msg,
	writes: (success, { orgId }) =>
		success._tag === "SavedRetention" ? [ReadRetentionPolicy.set({ orgId }, success.policy)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ payload }) =>
					client.retention.update({ payload }).pipe(
						Effect.match({
							onSuccess: (policy) => Msg.SavedRetention({ policy }),
							onFailure: (error) => Msg.FailedSave({ error: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

export class RetryRetention extends Command.Service<RetryRetention>()("retention/Retry", {
	invalidates: () => [RetentionTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const ReadRetentionClock = Command.make("retention/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

export const RetentionTabDef = Html.component({
	name: "RetentionTab",
	props: RetentionTabProps,
	model: RetentionTabModel,
	message: RetentionTabMessage,
	queries: {
		policy: { query: ReadRetentionPolicy, args: ({ props }) => ({ orgId: props.orgId }) },
		sources: { query: ListRetentionSources, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof RetentionTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedSave: unknown }>

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const update: Update = {
	ClickedRetry: ($) => $.run(RetryRetention.make({})),
	ChangedPeriod: ($, { signal, value }) => {
		const draft = draftOf($)
		return draft === null || !canManage($.props)
			? $.model
			: Option.match(parsePeriod(value), {
					onNone: () => $.model,
					onSome: (days) =>
						$.evolve({ edits: { ...draft, [signal]: days } }).run(ReadRetentionClock.make({})),
				})
	},
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ClickedDiscard: ($) => $.evolve({ edits: null }),
	ClickedSave: ($) => {
		const policy = policyOf($.queries)
		const changed = changedSignals($)
		if (policy === null || $.model.edits === null || $.model.isSaving || !canManage($.props))
			return $.model
		if (changed.length === 0) return $.model
		return $.evolve({ isSaving: true }).run(
			SaveRetention.make({ orgId: $.props.orgId, payload: patchOf(policy, $.model.edits, changed) }),
		)
	},
	// The saved policy is the stored one now: the form follows it again.
	SavedRetention: ($) =>
		$.evolve({ isSaving: false, edits: null }).run(toast("success", "Retention saved")),
	FailedSave: ($, { error }) =>
		$.evolve({ isSaving: false }).run(toast("error", "Couldn't save retention", error)),
}

const view: Impl["view"] = (h, model) => retentionTabView(h, { model, props: h.props, queries: h.queries })

export const RetentionTab = RetentionTabDef.make({ init: () => RETENTION_TAB_ENTRY, update, view })

export const seededRetentionTab = (seed: Partial<RetentionTabModel>) =>
	RetentionTabDef.make({ init: () => ({ ...RETENTION_TAB_ENTRY, ...seed }), update, view })

export const retentionTabLayers = [
	ReadRetentionPolicy.layer,
	ListRetentionSources.layer,
	SaveRetention.layer,
	RetryRetention.layer,
] as const
