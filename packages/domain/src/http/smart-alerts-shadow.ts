import { Schema } from "effect"
import { HttpTaggedError } from "./error-policy"

export class SmartAlertsShadowPersistenceError extends HttpTaggedError<SmartAlertsShadowPersistenceError>()(
	"@maple/http/errors/SmartAlertsShadowPersistenceError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.String),
	},
	{
		status: 503,
		code: "smart_alerts_shadow_unavailable",
		title: "Smart Alerts shadow results are temporarily unavailable",
		message: "Smart Alerts shadow results could not be read right now. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}
