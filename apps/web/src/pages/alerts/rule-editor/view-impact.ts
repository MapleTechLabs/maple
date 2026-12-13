// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The before-and-after block, once the draft differs from the saved rule. */
import { abs } from "@maple/math"
import { type AlertRulePreviewResponse, UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { breachStatsFromPreview, formatBreachDuration } from "@maple/web-data/alerts/breach-stats"
import { displaySignalType, formatSignalValue } from "@maple/web-data/alerts/form-utils"
import { diffRuleForms, incidentsClearedByDraft } from "@maple/web-data/alerts/preview-insights"
import { rowsToAlertIncidentDocuments } from "@maple/web-data/collections/alerts"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isEvaluationChanged } from "./state"
import { draftPreviewOf, type EditorView, type H, savedPreviewOf } from "./view-state"

const Figure = (h: H, before: string, after: string, caption: string, tone: "good" | "warn" | "neutral") =>
	h.div.children(
		h.p
			.class("flex items-baseline gap-2 text-2xl font-semibold tabular-nums")
			.children(
				h.span.class("text-muted-foreground line-through decoration-1").children(before),
				h.span
					.class(
						cn(tone === "good" && "text-severity-info", tone === "warn" && "text-severity-warn"),
					)
					.children(after),
			),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(caption),
	)

/** Would-fire marks across the window, placed by start time. */
const FireRail = (
	h: H,
	label: string,
	preview: AlertRulePreviewResponse | null,
	domain: Readonly<{ min: number; max: number }>,
	tone: "muted" | "crit",
) => {
	const span = Num.ReducerMax.combine(Num.subtract(domain.max, domain.min), 1)
	const marks = Arr.flatMap(preview?.wouldFire ?? [], (fire) => {
		const start = toEpochMs(fire.start)
		const end = toEpochMs(fire.end)
		if (!Number.isFinite(start) || !Number.isFinite(end)) return []
		const left = Num.ReducerMin.combine(
			Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(start, domain.min), span), 0),
			1,
		)
		const width = Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(end, start), span), 0.004)
		return [
			{
				key: `${fire.groupKey}:${fire.start}`,
				left,
				width: Num.ReducerMin.combine(width, Num.subtract(1, left)),
			},
		]
	})
	return h.div.class("grid grid-cols-[48px_minmax(0,1fr)] items-center gap-2").children(
		h.span.class("text-right text-2xs text-muted-foreground").children(label),
		h.div
			.attrs({
				class: "relative h-2 rounded-sm bg-surface-sunken",
				"aria-label": `${label}: ${marks.length} alerts`,
			})
			.children(
				...Arr.map(marks, (mark) =>
					h.span.key(mark.key).attrs({
						class: cn(
							"absolute inset-y-0 min-w-0.5 rounded-2xs",
							tone === "crit" ? "bg-severity-error" : "bg-foreground-subtle",
						),
						style: `left: ${Num.multiply(mark.left, 100)}%; width: ${Num.multiply(mark.width, 100)}%`,
					}),
				),
			),
	)
}

const ClearedBlock = (
	h: H,
	cleared: ReturnType<typeof incidentsClearedByDraft>,
	display: ReturnType<typeof displaySignalType>,
) =>
	cleared.length > 0 &&
	h.div
		.class("border-l-2 border-severity-warn py-0.5 pl-3 text-xs")
		.children(
			Typography(h, { tone: "foreground", as: "p" }).children(
				String(cleared.length),
				" open",
				" ",
				pluralize(cleared.length, "incident"),
				" would clear under this edit",
			),
			h.ul
				.class("mt-0.5 text-muted-foreground")
				.children(
					...Arr.map(cleared.slice(0, 3), (incident) =>
						h.li
							.key(incident.id)
							.children(
								incident.groupKey === null || incident.groupKey === UNGROUPED_GROUP_KEY
									? incident.ruleName
									: incident.groupKey,
								...(incident.lastObservedValue === null
									? []
									: [` at ${formatSignalValue(display, incident.lastObservedValue)}`]),
							),
					),
					...(cleared.length > 3
						? [h.li.children("and ", String(Num.subtract(cleared.length, 3)), " more")]
						: []),
				),
			h.p
				.class("mt-0.5 text-muted-foreground")
				.children("Takes effect on the next check after saving."),
		)

export const EditImpact = (h: H, v: EditorView) => {
	const saved = v.model.savedForm
	const form = v.form
	if (saved === null) return null
	const changes = diffRuleForms(saved, form)
	if (changes.length === 0) return null
	const draft = draftPreviewOf(v, form)
	const isChanged = isEvaluationChanged({ savedForm: saved, form })
	const replay = isChanged
		? savedPreviewOf(v, saved)
		: { preview: draft.preview, isLoading: false, error: null }
	const incidents =
		AsyncResult.isSuccess(v.queries.incidents) && v.queries.incidents.value._tag === "Rows"
			? Arr.filter(
					rowsToAlertIncidentDocuments(v.queries.incidents.value.rows),
					(incident) => incident.ruleId === v.model.editingRuleId && incident.status === "open",
				)
			: []
	const cleared = isChanged ? incidentsClearedByDraft(incidents, draft.preview) : []
	const before = breachStatsFromPreview(replay.preview)
	const after = breachStatsFromPreview(draft.preview)
	const delta = Num.subtract(after.breachCount, before.breachCount)
	return h.div.class("space-y-3 border-b px-4 pt-3 pb-4").children(
		Eyebrow(h, { variant: "label" }, [
			"Before and after · ",
			String(changes.length),
			" unsaved ",
			pluralize(changes.length, "change"),
		]),
		replay.isLoading || draft.isLoading
			? Skeleton(h, { className: "h-14 w-full" })
			: HStack(h, { align: "stretch", wrap: true, className: "gap-x-10 gap-y-3" }).children(
					Figure(
						h,
						String(before.breachCount),
						countLabel(after.breachCount, "alert"),
						delta === 0
							? "Same number of alerts in this window"
							: `${abs(delta)} ${delta < 0 ? "fewer" : "more"} than the saved rule`,
						delta < 0 ? "good" : delta > 0 ? "warn" : "neutral",
					),
					Figure(
						h,
						formatBreachDuration(before.longestRunMs),
						formatBreachDuration(after.longestRunMs),
						"longest time firing",
						"neutral",
					),
				),
		h.div
			.class("space-y-1")
			.children(
				FireRail(h, "before", replay.preview, v.windowMs, "muted"),
				FireRail(h, "after", draft.preview, v.windowMs, "crit"),
			),
		HStack(h, { gap: "1.5", align: "stretch", wrap: true, as: "ul", className: "text-xs" }).children(
			...Arr.map(changes, (change) =>
				h.li
					.key(change.field)
					.class("rounded-sm border bg-surface-sunken px-2 py-1")
					.children(
						Typography(h, { tone: "muted" }).children(change.field, " "),
						h.span.class("font-mono text-muted-foreground line-through").children(change.before),
						Typography(h, { tone: "muted" }).children(" → "),
						Typography(h, { mono: true }).children(change.after),
					),
			),
		),
		ClearedBlock(h, cleared, displaySignalType(form)),
	)
}
