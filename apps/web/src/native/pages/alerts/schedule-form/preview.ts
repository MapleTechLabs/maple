// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's live coverage preview: the draft drawn as it is edited, no save needed. */
import type { OnCallShift } from "@maple/alerting-core/oncall"
import { OnCallOverride, OnCallTimeZone } from "@maple/domain/http"
import type { V2OnCallOverride } from "@maple/domain/http/v2"
import type { UserId } from "@maple/primitives"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { Html } from "@effect/ui/html"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { zonedDayStart } from "@maple/views/kit/ShiftTimeline"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import type { PreviewNote, PreviewShift, RangeDays } from "../../../../page/alerts/shared/coverage-preview"
import { memberName, type OrgMember } from "../../../../page/alerts/shared/org-members"
import {
	draftCoverage,
	layerOnCallAt,
	previewLayerOf,
	previewRange,
} from "../../../../page/alerts/shared/schedule-coverage"
import { layerStartMs, type LayerDraft } from "../../../../page/alerts/shared/schedule-draft"
import { CoveragePreview } from "../../../kit/CoveragePreview"
import { type OverridesState, PREVIEW_SCOPE } from "./def"
import { ScheduleFormMessage as Msg } from "./messages"

const isZone = Schema.is(OnCallTimeZone)

const layerName = (name: string, index: number) =>
	Str.trim(name) === "" ? `Layer ${index + 1}` : Str.trim(name)

/** What the preview reads: the draft, the members, the clock and where it looks. */
export type PreviewInputs = Readonly<{
	timeZone: string
	layers: ReadonlyArray<LayerDraft>
	members: ReadonlyArray<OrgMember> | null
	nowMs: number
	/** A new schedule: its starts are the user's own, so an early one is worth explaining. */
	isNew: boolean
}>

/** Plain-language notes on the draft's layers, one per thing the preview cannot say by itself. */
export const previewNotes = (inputs: PreviewInputs): ReadonlyArray<PreviewNote> => {
	const todayMs = isZone(inputs.timeZone) ? zonedDayStart(inputs.nowMs, inputs.timeZone) : inputs.nowMs
	return Arr.flatMap(inputs.layers, (layer, index): ReadonlyArray<PreviewNote> => {
		const name = layerName(layer.name, index)
		if (layer.participants.length === 0)
			return [{ tone: "warn", text: `${name} has no people, so it covers nothing.` }]
		// A saved schedule's start is always behind it, and a new layer starts today by default.
		const startedEarlier =
			inputs.isNew && Option.exists(layerStartMs(layer, inputs.timeZone), (ms) => ms < todayMs)
		if (!startedEarlier) return []
		const under = `${name} started before today, so the rotation is already under way`
		return [
			{
				tone: "info",
				text: Option.match(layerOnCallAt(layer, inputs.timeZone, inputs.nowMs), {
					onNone: () => `${under}.`,
					onSome: (userId) => `${under}: ${memberName(inputs.members, userId)} is on call now.`,
				}),
			},
		]
	})
}

const decodeOverride = Schema.decodeUnknownResult(OnCallOverride)

/** The API's overrides as the engine reads them; one it cannot read (a bad instant) is left out. */
export const engineOverrides = (overrides: ReadonlyArray<V2OnCallOverride>): ReadonlyArray<OnCallOverride> =>
	Arr.filterMap(overrides, (override) =>
		decodeOverride({
			id: override.id,
			userId: override.user_id,
			startsAt: toEpochMs(override.starts_at),
			endsAt: toEpochMs(override.ends_at),
			createdAt: toEpochMs(override.created_at),
		}),
	)

const asPreview = (shift: OnCallShift): PreviewShift => ({
	userId: shift.userId,
	startMs: shift.startMs,
	endMs: shift.endMs,
	isOverride: shift.source.kind === "override",
})

/** Who the loaded member list still names; unknown is everyone, as the saved schedule reads it. */
const presenceOf = (members: ReadonlyArray<OrgMember> | null) =>
	members === null || members.length === 0
		? undefined
		: (userId: UserId) => Arr.some(members, (member) => member.userId === userId)

export const SchedulePreview = (
	h: Html.H<Msg>,
	inputs: PreviewInputs &
		Readonly<{
			weekOffset: number
			rangeDays: RangeDays
			overrides: ReadonlyArray<V2OnCallOverride>
			overridesState: OverridesState
		}>,
) => {
	const { layers, members, nowMs, weekOffset } = inputs
	const timeZone = isZone(inputs.timeZone) ? inputs.timeZone : "UTC"
	const range = previewRange(nowMs, timeZone, weekOffset, Number(inputs.rangeDays))
	// Overrides beat every layer when paging, so the preview layers them over the draft too.
	const coverage = draftCoverage(
		{ timeZone: inputs.timeZone, layers },
		engineOverrides(inputs.overrides),
		range.startMs,
		range.endMs,
		nowMs,
		presenceOf(members),
	)
	const overridesNote: ReadonlyArray<PreviewNote<Msg>> =
		inputs.overridesState === "failed" || inputs.overridesState === "retrying"
			? [
					{
						tone: "info",
						text: "Overrides could not be loaded, so gaps may be filled.",
						action: {
							label: "Try again",
							onClick: Msg.ClickedRetryOverrides(),
							isDisabled: inputs.overridesState === "retrying",
						},
					},
				]
			: []
	return CoveragePreview(h, {
		scope: PREVIEW_SCOPE,
		title: "Coverage preview",
		timeZone,
		fromMs: range.startMs,
		toMs: range.endMs,
		nowMs,
		weekOffset,
		rangeDays: inputs.rangeDays,
		lanes: Arr.map(layers, (layer, index) => ({
			key: layer.key,
			label: layerName(layer.name, index),
			detail: `Layer ${index + 1}`,
			shifts: Option.map(coverage.layers[index] ?? Option.none(), Arr.map(asPreview)),
			emptyText:
				layer.participants.length === 0
					? "Add people to see shifts"
					: Option.isNone(previewLayerOf(layer, timeZone))
						? "Fix this layer to see shifts"
						: "Not active in this period",
		})),
		final: Arr.map(coverage.final, asPreview),
		gaps: coverage.gaps,
		nameOf: (userId) => memberName(members, userId),
		onPrevious: Msg.ClickedPreviewPrevious(),
		onNext: Msg.ClickedPreviewNext(),
		onToday: Msg.ClickedPreviewToday(),
		onRange: (days) => Msg.PickedPreviewRange({ days }),
		onFocusGap: (index) => Msg.ClickedPreviewGap({ index }),
		// A draft has no past to look back on.
		isPreviousDisabled: weekOffset <= 0,
		notes: [...overridesNote, ...previewNotes(inputs)],
		// Until the overrides land nothing can be said about gaps: one may cover them.
		placeholder:
			inputs.overridesState === "loading" ? Skeleton(h, { className: "h-40 w-full" }) : undefined,
	})
}

type PreviewArgs = Parameters<typeof SchedulePreview>[1]

const drawPreview = (
	h: Html.H<Msg>,
	timeZone: string,
	layers: PreviewArgs["layers"],
	members: PreviewArgs["members"],
	nowMs: number,
	weekOffset: number,
	rangeDays: RangeDays,
	isNew: boolean,
	overrides: PreviewArgs["overrides"],
	overridesState: OverridesState,
) =>
	SchedulePreview(h, {
		timeZone,
		layers,
		members,
		nowMs,
		isNew,
		weekOffset,
		rangeDays,
		overrides,
		overridesState,
	})

/** Redrawn only when the zone, layers, members, overrides, minute or range change, not on every key. */
export const LazySchedulePreview = (h: Html.H<Msg>, inputs: PreviewArgs) =>
	h.lazy(
		drawPreview,
		inputs.timeZone,
		inputs.layers,
		inputs.members,
		inputs.nowMs,
		inputs.weekOffset,
		inputs.rangeDays,
		inputs.isNew,
		inputs.overrides,
		inputs.overridesState,
	)
