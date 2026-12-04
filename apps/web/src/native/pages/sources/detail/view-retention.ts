// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's Retention section (Effect UI), as the Foldkit source page's `view-retention`. */
import type { Html } from "effect/ui/html"
import type { V2RetentionPolicy, V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { isAdjustableRetentionSignal, type RetentionSignal } from "@maple/domain/retention"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	changeSentence,
	FIXED_PERIOD_NOTE,
	periodLabel,
	periodOptions,
	READ_ONLY_NOTE,
	SIGNAL_DESCRIPTIONS,
	SIGNAL_LABELS,
} from "../../../model/kit/retention"
import { GatedControl } from "../../../kit/GatedControl"
import { AdminOnlyNote, SectionNote, SettingsSection } from "../../../kit/SettingsSection"
import {
	draftOf,
	effectiveDays,
	INHERIT,
	type RetentionEdit,
	type RetentionSet,
	signalsOf,
	storedSet,
} from "./retention"
import { SettingsTabMessage as Msg } from "./settings-messages"

type H = Html.H<Msg>

export const OWN_WAREHOUSE_NOTE =
	"Your organization's own ClickHouse keeps its own retention, so periods set here do not apply."

export type RetentionInputs = Readonly<{
	source: V2Source
	edit: RetentionEdit
	policy: AsyncResult.AsyncResult<V2RetentionPolicy, LoadFailure>
	grants: ReadonlyArray<Policy.Permission>
	clock: Readonly<{ nowMs: number; timeZone: string }>
}>

const RowDescription = (
	h: H,
	policy: V2RetentionPolicy,
	stored: RetentionSet,
	draft: RetentionSet,
	signal: RetentionSignal,
	inputs: RetentionInputs,
) => {
	const from = effectiveDays(policy, stored, signal)
	const to = effectiveDays(policy, draft, signal)
	const edit = { _tag: "Source", sourceId: inputs.source.id, days: draft[signal] } as const
	const sentence = changeSentence(policy, signal, { from, to, edit }, inputs.clock)
	return sentence === null
		? Typography(h, { size: "sm", tone: "muted", className: "font-prose" }).children(
				SIGNAL_DESCRIPTIONS[signal],
				isAdjustableRetentionSignal(signal) ? null : FIXED_PERIOD_NOTE,
			)
		: Typography(h, { size: "sm", tone: "foreground", className: "font-prose" }).children(sentence)
}

const SignalRow = (
	h: H,
	inputs: RetentionInputs,
	policy: V2RetentionPolicy,
	stored: RetentionSet,
	draft: RetentionSet,
	signal: RetentionSignal,
) => {
	const id = `source-retention-${signal}`
	const own = draft[signal]
	return SettingRow(h, {
		ids: {
			control: isAdjustableRetentionSignal(signal) ? selectControlId(id) : id,
			label: `${id}-label`,
			description: `${id}-description`,
		},
		label: SIGNAL_LABELS[signal],
		description: RowDescription(h, policy, stored, draft, signal, inputs),
		className: "p-4",
		control: [
			!isAdjustableRetentionSignal(signal)
				? Typography(h, { size: "sm", tone: "muted" })
						.id(id)
						.children(periodLabel(policy.organization.days[signal]))
				: GatedControl(h, { grants: inputs.grants }, "retention:manage", (isDisabled) =>
						SelectControl(h, {
							id,
							size: "sm",
							className: "w-48",
							value: own === null ? INHERIT : String(own),
							isDisabled: isDisabled || inputs.edit.isSaving,
							labelledBy: `${id}-label`,
							describedBy: `${id}-description`,
							entries: [
								selectOption(
									INHERIT,
									`Organization (${periodLabel(policy.organization.days[signal])})`,
								),
								...Arr.map(periodOptions(), (option) =>
									selectOption(option.value, option.label),
								),
							],
							onChange: (value) => Msg.ChangedRetentionPeriod({ signal, value }),
						}),
					),
		],
	})
}

const Loaded = (h: H, inputs: RetentionInputs, policy: V2RetentionPolicy) => {
	if (policy.storage === "own_warehouse") return SectionNote(h, OWN_WAREHOUSE_NOTE)
	const stored = storedSet(policy, inputs.source.id)
	const draft = draftOf(inputs.edit, policy, inputs.source.id)
	const rows = h.div
		.class("divide-y")
		.children(
			...Arr.map(signalsOf(inputs.source), (signal) =>
				SignalRow(h, inputs, policy, stored, draft, signal),
			),
		)
	return Policy.can(inputs.grants, "retention:manage")
		? rows
		: h.div.children(AdminOnlyNote(h, [READ_ONLY_NOTE], "px-4 pt-4"), rows)
}

const NotLoaded = (h: H, inputs: RetentionInputs, failure: LoadFailure | null) =>
	failure !== null
		? ErrorState(h, {
				failure,
				title: "Couldn't load retention",
				variant: "row",
				onRetry: Msg.ClickedRetryRetention(),
			})
		: SkeletonList(h, {
				rows: signalsOf(inputs.source).length,
				label: "Loading retention",
				className: "p-4",
			})

/** How long this source keeps each signal it can send, against the organization's periods. */
export const RetentionSection = (h: H, inputs: RetentionInputs) =>
	SettingsSection(
		h,
		{
			id: "source-settings-retention",
			title: "Retention",
			description: [
				"How long this source keeps each signal. Follow the organization, or keep a signal shorter or longer.",
			],
			padded: false,
		},
		[
			// Loaded data stays while it refetches, so the draft is still compared against it.
			AsyncResult.isSuccess(inputs.policy)
				? Loaded(h, inputs, inputs.policy.value)
				: AsyncResult.matchWithError(inputs.policy, {
						onInitial: () => NotLoaded(h, inputs, null),
						onError: (failure) => NotLoaded(h, inputs, failure),
						onDefect: (defect) => NotLoaded(h, inputs, toLoadFailure(defect)),
						onSuccess: ({ value }) => Loaded(h, inputs, value),
					}),
		],
	)
