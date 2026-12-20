import { optionalString } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const cancellationReviewConfig = Config.all({
	/** Channel in Maple's own workspace that plan-cancellation reports are posted to. */
	MAPLE_CANCELLATION_SLACK_CHANNEL_ID: optionalString("MAPLE_CANCELLATION_SLACK_CHANNEL_ID"),
	/** Channel in the linked Hazel workspace that plan-cancellation reports are also posted to. */
	MAPLE_CANCELLATION_HAZEL_CHANNEL_ID: optionalString("MAPLE_CANCELLATION_HAZEL_CHANNEL_ID"),
	/** Clerk dashboard instance URL that cancellation reports link orgs into. */
	MAPLE_CLERK_DASHBOARD_URL: optionalString("MAPLE_CLERK_DASHBOARD_URL"),
})

export const readCancellationReviewConfig = readOptionalConfig(cancellationReviewConfig)
