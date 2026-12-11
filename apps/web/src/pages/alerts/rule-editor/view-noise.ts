// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "After it fires": resolving, reminders, and alerting on no data. */
import { ruleFormCanAlertOnNoData, ruleFormIsGrouped } from "@maple/web-data/alerts/form-utils"
import { Label } from "@maple/views/kit/Label"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { String as Str } from "effect"
import type { RuleForm } from "./form"
import { SentenceClause, SentenceRow, SentenceSection } from "../../../kit/SentenceCard"
import { RuleEditorMessage as Msg } from "./messages"
import { InlineNumber, WasLine } from "./view-fields"
import type { EditorView, H } from "./view-state"

const NO_DATA_IDS = {
	control: "rule-no-data-input",
	label: "rule-no-data-label",
	description: "rule-no-data-description",
}

/** "After it fires"; `form` is the evaluated draft. */
export const NoiseSection = (h: H, v: EditorView, form: RuleForm) => {
	const { mountedForm: mounted, savedForm: saved } = v.model
	const isGrouped = ruleFormIsGrouped(form)
	const canAlertOnNoData = ruleFormCanAlertOnNoData(form)
	const values = (pick: (form: RuleForm) => string) => ({
		value: pick(form),
		mounted: mounted === null ? undefined : pick(mounted),
		previous: saved !== null && Str.trim(pick(saved)) !== Str.trim(pick(form)) ? pick(saved) : null,
	})
	const healthy = values((f) => f.consecutiveHealthyRequired)
	const renotify = values((f) => f.renotifyIntervalMinutes)
	return SentenceSection(h, { title: "After it fires" })(
		SentenceClause(
			h,
			SentenceRow(h).children(
				"Resolve after",
				InlineNumber(h, {
					id: "rule-consecutive-healthy",
					ariaLabel: "Resolve after",
					inputMode: "numeric",
					min: "1",
					isInvalid: v.invalid.has("rule-consecutive-healthy"),
					onInput: (value) => Msg.ChangedField({ field: "consecutiveHealthyRequired", value }),
					...healthy,
				}),
				"healthy checks.",
			),
			WasLine(h, [{ label: "Resolve after", previous: healthy.previous }]),
		),
		SentenceClause(
			h,
			SentenceRow(h).children(
				"Remind every",
				InlineNumber(h, {
					id: "rule-renotify",
					ariaLabel: "Remind while open, every",
					inputMode: "numeric",
					min: "1",
					isInvalid: v.invalid.has("rule-renotify"),
					onInput: (value) => Msg.ChangedField({ field: "renotifyIntervalMinutes", value }),
					...renotify,
				}),
				"min while open.",
			),
			WasLine(h, [{ label: "Remind interval", previous: renotify.previous, unit: "min" }]),
		),
		SentenceClause(
			h,
			SentenceRow(h).children(
				// The label wraps the switch: its whole line toggles, at the row's control height.
				Label(h, { className: "inline-flex min-h-9 items-center gap-2 sm:min-h-8" })
					.attrs({ id: NO_DATA_IDS.label, for: NO_DATA_IDS.control })
					.children(
						...SwitchControl(h, {
							id: "rule-no-data",
							inputId: NO_DATA_IDS.control,
							isChecked: form.alertOnNoData && canAlertOnNoData,
							isDisabled: !canAlertOnNoData,
							labelledBy: NO_DATA_IDS.label,
							describedBy: NO_DATA_IDS.description,
							onToggle: Msg.ToggledAlertOnNoData(),
						}),
						"Alert when there is no data",
					),
			),
			[
				Typography(h, { size: "xs", tone: "muted", as: "p" })
					.attr("id", NO_DATA_IDS.description)
					.children(
						!canAlertOnNoData
							? "Not available on a split rule that names several services."
							: isGrouped
								? "Count a group that stops reporting as a breach, once the rule has seen it. Resolve its incident to stop expecting it."
								: "Count an empty window as a breach. Off, those windows are skipped.",
					),
			],
		),
	)
}
