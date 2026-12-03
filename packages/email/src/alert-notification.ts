/**
 * Runtime renderer for the alert notification email.
 *
 * The markup lives in `templates/` and is compiled to
 * `src/generated/alert-notification.ts` (`bun run --cwd packages/email build`).
 * This module only splices those strings together.
 */
import { FRAGMENTS, PAGE } from "./generated/alert-notification"
import { escapeHtml } from "@maple/strings"
import { fill, preheaderPadding, truncate } from "./template"
import { brandValues, EMAIL_BRANDS, type EmailBrandId } from "./brand"
import { Array as Arr } from "effect"

/**
 * All values are pre-formatted strings — the api layer formats via the same
 * helpers the chat/Discord payload builders use, so channels never drift.
 */
export interface AlertNotificationProps {
	ruleName: string
	/** Human event label, e.g. "Triggered" / "Resolved" / "Test". */
	eventLabel: string
	/** Event emoji, e.g. 🚨 / ✅ / 🧪. */
	eventEmoji: string
	severity: string
	signalLabel: string
	/** Group key, or "all". */
	group: string
	/** Observed value + comparison, e.g. "5.2% > 1%". */
	observedSummary: string
	/** Evaluation window, e.g. "5m". */
	window: string
	/** Hex accent color for the event/severity, e.g. "#e01e5a". */
	accentColor: string
	/** Deep link to the alert in the org's dashboard. */
	linkUrl: string
	/** The product the org uses; Maple when absent. */
	brand?: EmailBrandId
}

const FG = "#e8dfd3"

export function renderAlertNotification(props: AlertNotificationProps): string {
	const {
		ruleName,
		eventLabel,
		eventEmoji,
		severity,
		signalLabel,
		group,
		observedSummary,
		window,
		accentColor,
		linkUrl,
	} = props

	const previewText = `${eventLabel}: ${ruleName} — ${observedSummary}`

	const detailRows = Arr.join(
		Arr.map(
			[
				{ label: "Severity", value: severity, valueColor: accentColor },
				{ label: "Signal", value: signalLabel, valueColor: FG },
				{ label: "Group", value: group, valueColor: FG },
				{ label: "Observed", value: observedSummary, valueColor: FG },
				{ label: "Window", value: window, valueColor: FG },
			],
			(row) => fill(FRAGMENTS.detailRow, row),
		),
		"\n",
	)

	return fill(
		PAGE,
		{
			previewText,
			accentColor,
			eventLabel,
			eventEmoji,
			ruleName: truncate(ruleName, 80),
			observedSummary,
			linkUrl,
			...brandValues(props.brand),
			alertsSignature: EMAIL_BRANDS[props.brand ?? "maple"].alertsSignature,
		},
		{ preheaderPad: escapeHtml(preheaderPadding(previewText)), detailRows },
	)
}
