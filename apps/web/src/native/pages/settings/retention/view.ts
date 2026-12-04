// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Retention tab's view: each signal's period, the sources with their own, and the save bar. */
import type { Html } from "effect/ui/html"
import {
	encodePublicId,
	PublicIdPrefixes,
	type V2RetentionDays,
	type V2RetentionPolicy,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { isAdjustableRetentionSignal, RETENTION_SIGNALS, type RetentionSignal } from "@maple/domain/retention"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SelectControl, selectControlId, selectOptions } from "@maple/views/kit/SelectControl"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../model/kit/docs"
import {
	changeSentence,
	FIXED_PERIOD_NOTE,
	overridingSources,
	periodLabel,
	periodOptions,
	READ_ONLY_NOTE,
	SIGNAL_DESCRIPTIONS,
	SIGNAL_LABELS,
} from "../../../model/kit/retention"
import { sourceHrefById } from "../../../model/sources/kit/shared"
import { AppRoute, hrefOf } from "../../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { SaveBar } from "../../../kit/SaveBar"
import { AdminOnlyNote, SectionNote, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import {
	canManage,
	changedSignals,
	draftOf,
	policyOf,
	type RetentionCtx,
	RetentionTabMessage as Msg,
	sourceNamesOf,
} from "./RetentionTab"

type H = Html.H<Msg>

const RowDescription = (
	h: H,
	ctx: RetentionCtx,
	policy: V2RetentionPolicy,
	draft: V2RetentionDays,
	signal: RetentionSignal,
) => {
	const from = policy.organization.days[signal]
	const to = draft[signal]
	const edit = { _tag: "Organization", days: to } as const
	const names = sourceNamesOf(ctx.queries)
	const sentence = changeSentence(
		policy,
		signal,
		{ from, to, edit },
		{ nowMs: ctx.model.nowMs, timeZone: ctx.props.timeZone },
		names === null ? null : names.length,
	)
	if (sentence !== null)
		return Typography(h, { size: "sm", tone: "foreground", className: "font-prose" }).children(sentence)
	if (!isAdjustableRetentionSignal(signal))
		return Typography(h, { size: "sm", tone: "muted", className: "font-prose" }).children(
			SIGNAL_DESCRIPTIONS[signal],
			FIXED_PERIOD_NOTE,
		)
	const overriding = overridingSources(policy, signal)
	return Typography(h, { size: "sm", tone: "muted", className: "font-prose" }).children(
		SIGNAL_DESCRIPTIONS[signal],
		overriding === 0
			? null
			: ` ${overriding === 1 ? "1 source keeps its" : `${overriding} sources keep their`} own period.`,
	)
}

const SignalRow = (
	h: H,
	ctx: RetentionCtx,
	policy: V2RetentionPolicy,
	draft: V2RetentionDays,
	signal: RetentionSignal,
) => {
	const id = `retention-${signal}`
	return SettingRow(h, {
		ids: {
			control: isAdjustableRetentionSignal(signal) ? selectControlId(id) : id,
			label: `${id}-label`,
			description: `${id}-description`,
		},
		label: SIGNAL_LABELS[signal],
		description: RowDescription(h, ctx, policy, draft, signal),
		className: "p-4",
		control: [
			!isAdjustableRetentionSignal(signal)
				? Typography(h, { size: "sm", tone: "muted" })
						.id(id)
						.children(periodLabel(policy.organization.days[signal]))
				: GatedControl(h, ctx.props, "retention:manage", (isDisabled) =>
						SelectControl(h, {
							id,
							size: "sm",
							className: "w-40",
							value: String(draft[signal]),
							isDisabled: isDisabled || ctx.model.isSaving,
							entries: selectOptions(periodOptions(policy.defaults[signal])),
							labelledBy: `${id}-label`,
							describedBy: `${id}-description`,
							onChange: (value) => Msg.ChangedPeriod({ signal, value }),
						}),
					),
		],
	})
}

/** An org on its own ClickHouse keeps that cluster's retention; nothing here would apply. */
const OwnWarehouseNotice = (h: H, ctx: RetentionCtx) =>
	Alert(h, { variant: "info", role: "status", className: "m-4 w-auto" }).children(
		AlertTitle(h).children("Your ClickHouse keeps its own retention"),
		AlertDescription(h).children(
			"Telemetry is stored in your organization's own ClickHouse, so it is kept for as long as the tables there say.",
			// Only a viewer who can open Data platform gets the link.
			...(ctx.props.canOpenDataPlatform
				? [
						" ",
						TextLink(h, {
							href: hrefOf(AppRoute.Settings({ search: { tab: "data-platform" } })),
						}).children("Data platform"),
					]
				: []),
		),
	)

const SignalsBody = (h: H, ctx: RetentionCtx) => {
	const policy = policyOf(ctx.queries)
	const draft = draftOf(ctx)
	if (policy !== null && draft !== null)
		return policy.storage === "own_warehouse"
			? OwnWarehouseNotice(h, ctx)
			: h.div
					.class("divide-y")
					.children(
						Arr.map(RETENTION_SIGNALS, (signal) => SignalRow(h, ctx, policy, draft, signal)),
					)
	const failure = AsyncResult.isFailure(ctx.queries.policy)
		? Option.getOrNull(AsyncResult.error(ctx.queries.policy))
		: null
	return failure !== null
		? ErrorState(h, {
				failure,
				title: "Couldn't load retention",
				variant: "row",
				onRetry: Msg.ClickedRetry(),
			})
		: SkeletonList(h, { rows: RETENTION_SIGNALS.length, label: "Loading retention", className: "p-4" })
}

const SignalsSection = (h: H, ctx: RetentionCtx, isOwnWarehouse: boolean) =>
	SettingsSection(
		h,
		{
			id: "settings-retention-signals",
			title: "Organization",
			description: [
				isOwnWarehouse
					? "How long each signal is kept is set in your organization's own ClickHouse, not here."
					: "How long Maple keeps each signal. Data keeps the period in force when it arrived, and each change says what it does before you save.",
			],
			padded: false,
		},
		[SignalsBody(h, ctx)],
	)

/** The source's name, or its public id while the names are not loaded. */
const sourceName = (ctx: RetentionCtx, id: string): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(sourceNamesOf(ctx.queries) ?? [], (source) => source.id === id),
			(source) => source.name,
		),
		() => encodePublicId(PublicIdPrefixes.source, id),
	)

/** "Logs 180 days, traces 7 days". */
const overrideSummary = (set: V2RetentionPolicy["sources"][number]["set"]): string =>
	Arr.join(
		Arr.flatMap(RETENTION_SIGNALS, (signal) => {
			const days = set[signal]
			return days === null ? [] : [`${SIGNAL_LABELS[signal]} ${periodLabel(days)}`]
		}),
		", ",
	)

const SourcesSection = (h: H, ctx: RetentionCtx, policy: V2RetentionPolicy) => {
	// Only a viewer who can open a source's settings is pointed there.
	const canOpenSources = Policy.can(ctx.props.grants, "sources:manage")
	return SettingsSection(
		h,
		{
			id: "settings-retention-sources",
			title: "Sources with their own period",
			description: [
				canOpenSources
					? "A source can keep a signal shorter or longer than the organization, from its Settings tab. Reads reach as far back as the longest of them."
					: "A source can keep a signal shorter or longer than the organization. Reads reach as far back as the longest of them.",
			],
			padded: false,
		},
		[
			policy.sources.length === 0
				? SectionNote(h, "Every source keeps the organization's periods.")
				: h.div.class("divide-y").children(
						Arr.map(policy.sources, (source) =>
							HStack(h, { gap: "3", justify: "between", className: "p-4" })
								.key(source.source_id)
								.children(
									// A source's settings need Manage sources; without it the name is plain text.
									canOpenSources
										? TextLink(h, {
												href: sourceHrefById(source.source_id, "settings"),
											}).children(sourceName(ctx, source.source_id))
										: Typography(h, { size: "sm" }).children(
												sourceName(ctx, source.source_id),
											),
									Typography(h, { size: "sm", tone: "muted", truncate: true }).children(
										overrideSummary(source.set),
									),
								),
						),
					),
		],
	)
}

const Footnote = (h: H) =>
	VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted", className: "font-prose" }).children(
			"Hourly rollups behind service charts and the service map keep 12 months, whatever is set here. ",
			DocsLink(h, docsUrl("retention"), "How retention works"),
		),
	)

export const retentionTabView = (h: H, ctx: RetentionCtx) => {
	const policy = policyOf(ctx.queries)
	const isOwnWarehouse = policy?.storage === "own_warehouse"
	const isManaged = policy?.storage === "managed"
	const changed = changedSignals(ctx)
	return SettingsSections(h, [
		// Only once the policy says the periods are Maple's: on its own ClickHouse nobody changes them here.
		...(canManage(ctx.props) || !isManaged ? [] : [AdminOnlyNote(h, [READ_ONLY_NOTE])]),
		SignalsSection(h, ctx, isOwnWarehouse),
		// On its own ClickHouse nothing set here applies, so the notice stands alone.
		...(isOwnWarehouse
			? []
			: [...(policy === null ? [] : [SourcesSection(h, ctx, policy)]), Footnote(h)]),
		...SaveBar(h, {
			isDirty: changed.length > 0,
			isPending: ctx.model.isSaving,
			changeCount: changed.length,
			onDiscard: Msg.ClickedDiscard(),
			onSave: Msg.ClickedSave(),
		}),
	])
}
