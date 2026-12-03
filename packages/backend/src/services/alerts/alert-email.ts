import { AlertDeliveryError } from "@maple/domain/http"
import { renderAlertNotification } from "@maple/email/alert-notification"
import type { BrandId } from "@maple/domain/brand"
import { Effect } from "effect"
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
	brand: BrandId = "maple",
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
