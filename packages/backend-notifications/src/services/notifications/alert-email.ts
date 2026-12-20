import { AlertDeliveryError } from "@maple/domain/http"
import { renderAlertDigest, renderAlertNotification } from "@maple/email/alert-notification"
import type { EmailBrand } from "@maple/email/brand"
import { Array as Arr, Effect, String as Str } from "effect"
import {
	displayGroup,
	eventTypeEmoji,
	formatAlertHeadline,
	formatEventTypeLabel,
	formatObservedSummary,
	formatSignalLabel,
	formatRuleWindow,
	alertAccentColor,
	type TemplateRenderContext,
} from "./alert-formatting"
import type { ChatDigestItem } from "./delivery/chat-digest"

export interface AlertEmailContent {
	readonly subject: string
	readonly html: string
}

/**
 * Render the alert notification email from the same pre-formatted values the
 * chat/Discord payload builders use, so channels never drift. Custom
 * notification templates are not consulted for email — HTML email can't safely
 * render arbitrary user Markdown, so email always uses the built-in format.
 */
export const buildAlertEmailContent = (
	context: TemplateRenderContext,
	linkUrl: string,
	brand?: EmailBrand,
): Effect.Effect<AlertEmailContent, AlertDeliveryError> =>
	Effect.try({
		// Synchronous: the template is a compiled string, spliced in place.
		try: () => {
			const eventLabel = formatEventTypeLabel(context.eventType)
			const emoji = eventTypeEmoji(context.eventType)
			const html = renderAlertNotification({
				ruleName: context.ruleName,
				eventLabel,
				eventEmoji: emoji,
				severity: context.severity,
				signalLabel: formatSignalLabel(context),
				group: displayGroup(context) ?? "all",
				observedSummary: formatObservedSummary(context),
				window: formatRuleWindow(context),
				accentColor: alertAccentColor(context.eventType, context.severity),
				linkUrl,
				brand,
			})
			return {
				subject: `${emoji} ${formatAlertHeadline(context)}`,
				html,
			}
		},
		catch: (error) =>
			new AlertDeliveryError({
				message:
					error instanceof Error
						? `Failed to render alert email: ${error.message}`
						: "Failed to render alert email",
				destinationType: "email",
			}),
	})

/** "8 triggered, 4 resolved": the burst's counts in the order its first line of each kind appears. */
const digestSummary = (items: ReadonlyArray<ChatDigestItem>): string =>
	Arr.join(
		Arr.map(Arr.dedupe(Arr.map(items, (item) => item.eventType)), (eventType) => {
			const count = Arr.countBy(items, (item) => item.eventType === eventType)
			return `${count} ${Str.toLowerCase(formatEventTypeLabel(eventType))}`
		}),
		", ",
	)

/**
 * One email for a burst of one rule's opens and resolves to one destination: the alert email's
 * layout with a row per incident, its state and its group. `linkUrl` is the rule's page.
 */
export const buildAlertDigestEmailContent = (
	ruleName: string,
	items: Arr.NonEmptyReadonlyArray<ChatDigestItem>,
	linkUrl: string,
	brand?: EmailBrand,
): Effect.Effect<AlertEmailContent, AlertDeliveryError> =>
	Effect.try({
		try: () => {
			const anyTrigger = Arr.some(items, (item) => item.eventType === "trigger")
			const anyCritical = Arr.some(items, (item) => item.severity === "critical")
			const emoji = eventTypeEmoji(anyTrigger ? "trigger" : "resolve")
			const summary = digestSummary(items)
			const html = renderAlertDigest({
				ruleName,
				eventLabel: `${items.length} alerts`,
				eventEmoji: emoji,
				summary,
				accentColor: alertAccentColor(
					anyTrigger ? "trigger" : "resolve",
					anyCritical ? "critical" : "warning",
				),
				lines: Arr.map(items, (item) => ({
					eventLabel: formatEventTypeLabel(item.eventType),
					group: displayGroup(item) ?? "all",
					accentColor: alertAccentColor(item.eventType, item.severity),
				})),
				linkUrl,
				brand,
			})
			return { subject: `${emoji} ${ruleName}: ${summary}`, html }
		},
		catch: (error) =>
			new AlertDeliveryError({
				message:
					error instanceof Error
						? `Failed to render alert digest email: ${error.message}`
						: "Failed to render alert digest email",
				destinationType: "email",
			}),
	})
