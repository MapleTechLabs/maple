/** Deliveries where one destination was paged and another chose to send nothing, newest first. */
import { AlertDeliveryEventDocument, type AlertDeliveryStatus } from "@maple/domain/http"
import { DateTime, Number as Num, Schema } from "effect"
import { INCIDENT_ID, NOW, ruleRow } from "../../../../kit/alert-test-rows"
import { chainDestinations } from "./escalation-test-fixtures"

const decodeDelivery = Schema.decodeUnknownSync(AlertDeliveryEventDocument)

const deliveryOf = (
	n: number,
	destination: number,
	eventType: "trigger" | "renotify",
	status: AlertDeliveryStatus,
	minutesAgo: number,
	providerMessage: string,
): AlertDeliveryEventDocument => {
	const at = DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(minutesAgo, 60_000))))
	const target = chainDestinations[destination]
	return decodeDelivery({
		id: `00000000-0000-4000-8000-00000000de0${n}`,
		incidentId: INCIDENT_ID,
		ruleId: ruleRow(1).id,
		destinationId: target?.id,
		destinationName: target?.name,
		destinationType: target?.type,
		deliveryKey: `delivery-${n}`,
		eventType,
		attemptNumber: 1,
		status,
		scheduledAt: at,
		attemptedAt: at,
		providerMessage,
		providerReference: null,
		responseCode: null,
		errorMessage: null,
	})
}

const OFF = "Skipped: alert notifications are off for this Slack workspace"

export const skippedDeliveries: ReadonlyArray<AlertDeliveryEventDocument> = [
	deliveryOf(4, 6, "renotify", "skipped", 5, OFF),
	deliveryOf(3, 0, "renotify", "success", 5, "Delivered"),
	deliveryOf(2, 6, "trigger", "skipped", 20, OFF),
	deliveryOf(1, 0, "trigger", "success", 20, "Delivered"),
]
