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
import { brandValues, type EmailBrand } from "./brand"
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
	brand?: EmailBrand | undefined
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
		},
		{ preheaderPad: escapeHtml(preheaderPadding(previewText)), detailRows },
	)
}

/** One incident in a digest: its state and its group, coloured like the single alert email. */
export interface AlertDigestLine {
	/** Human event label, e.g. "Triggered" / "Resolved". */
	eventLabel: string
	/** Group key, or "all". */
	group: string
	/** Hex accent color for the event/severity. */
	accentColor: string
}

export interface AlertDigestProps {
	ruleName: string
	/** The headline label, e.g. "12 alerts". */
	eventLabel: string
	eventEmoji: string
	/** What the lines add up to, e.g. "8 triggered, 4 resolved". */
	summary: string
	accentColor: string
	lines: ReadonlyArray<AlertDigestLine>
	/** The rule's page, since a digest covers many incidents. */
	linkUrl: string
	brand?: EmailBrand | undefined
}

/** The alert email laid out for a burst of one rule: one detail row per incident. */
export function renderAlertDigest(props: AlertDigestProps): string {
	const { ruleName, eventLabel, eventEmoji, summary, accentColor, lines, linkUrl } = props
	const previewText = `${eventLabel}: ${ruleName}: ${summary}`
	const detailRows = Arr.join(
		Arr.map(lines, (line) =>
			fill(FRAGMENTS.detailRow, {
				label: line.eventLabel,
				value: line.group,
				valueColor: line.accentColor,
			}),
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
			observedSummary: summary,
			linkUrl,
			...brandValues(props.brand),
		},
		{ preheaderPad: escapeHtml(preheaderPadding(previewText)), detailRows },
	)
}
