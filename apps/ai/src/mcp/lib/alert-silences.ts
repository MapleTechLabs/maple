import { Array as Arr, Effect, Option } from "effect"
import type {
	AlertForbiddenError,
	AlertPersistenceError,
	AlertSilenceDocument,
	AlertSilenceMatchers,
	AlertSilenceNotFoundError,
	AlertValidationError,
} from "@maple/domain/http"
import type { AlertSilenceRow } from "@maple/domain/mcp-outputs"
import { McpInvalidInputError } from "../tools/types"
import { toMcpHttpError } from "./map-http-error"
import { doc } from "./tool-doc"

export const ALERT_SILENCE_STATUSES = ["scheduled", "active", "ended"] as const

type SilenceRow = typeof AlertSilenceRow.Type

export const toAlertSilenceRow = (silence: AlertSilenceDocument): SilenceRow => ({
	id: silence.id,
	reason: silence.reason,
	matchers: {
		...Option.match(Option.fromUndefinedOr(silence.matchers.ruleIds), {
			onNone: () => undefined,
			onSome: (ruleIds) => ({ ruleIds: [...ruleIds] }),
		}),
		...Option.match(Option.fromUndefinedOr(silence.matchers.tags), {
			onNone: () => undefined,
			onSome: (tags) => ({ tags: [...tags] }),
		}),
		...Option.match(Option.fromUndefinedOr(silence.matchers.services), {
			onNone: () => undefined,
			onSome: (services) => ({ services: [...services] }),
		}),
		...Option.match(Option.fromUndefinedOr(silence.matchers.environments), {
			onNone: () => undefined,
			onSome: (environments) => ({ environments: [...environments] }),
		}),
	},
	status: silence.status,
	startsAt: silence.startsAt,
	endsAt: silence.endsAt,
	createdBy: silence.createdBy,
})

/** The matchers as one line, e.g. `services: checkout AND environments: production`. */
export const formatSilenceMatchers = (matchers: SilenceRow["matchers"] | AlertSilenceMatchers): string => {
	const entries: ReadonlyArray<readonly [string, ReadonlyArray<string> | undefined]> = [
		["rules", matchers.ruleIds],
		["tags", matchers.tags],
		["services", matchers.services],
		["environments", matchers.environments],
	]
	const parts = Arr.flatMap(entries, ([label, values]) =>
		values === undefined || values.length === 0 ? [] : [`${label}: ${Arr.join(values, ", ")}`],
	)
	return parts.length === 0 ? "-" : Arr.join(parts, " AND ")
}

export const silenceFields = (silence: SilenceRow) =>
	doc.fields([
		["ID", silence.id],
		["Reason", silence.reason],
		["Status", silence.status],
		["Matches", formatSilenceMatchers(silence.matchers)],
		["Starts", silence.startsAt],
		["Ends", silence.endsAt],
		["Created by", silence.createdBy],
	])

export const silenceNotFound = (silenceId: string) =>
	new McpInvalidInputError({
		message: `Alert silence not found: ${silenceId}. Use list_alert_silences to find silence IDs.`,
		parameter: "silence_id",
	})

const failWith = (pipeName: string) => (error: AlertForbiddenError | AlertPersistenceError) =>
	Effect.fail(toMcpHttpError(pipeName)(error))

/** manage_alert_silence action=create failures: an invalid window or matcher is the caller's to fix. */
export const createSilenceErrors = {
	// The details name what to fix (which rule ids do not exist), so they ride along.
	"@maple/http/errors/AlertValidationError": (error: AlertValidationError) =>
		Effect.fail(
			new McpInvalidInputError({
				message: Arr.join(
					[
						`Invalid alert silence: ${error.message}`,
						...Arr.filter(error.details, (detail) => detail !== error.message),
					],
					". ",
				),
			}),
		),
	"@maple/http/errors/AlertForbiddenError": failWith("manage_alert_silence"),
	"@maple/http/errors/AlertPersistenceError": failWith("manage_alert_silence"),
}

/** manage_alert_silence action=end failures: an unknown id is invalid input on silence_id. */
export const endSilenceErrors = {
	"@maple/http/errors/AlertSilenceNotFoundError": (error: AlertSilenceNotFoundError) =>
		Effect.fail(silenceNotFound(error.silenceId)),
	// A maintenance window's silence is ended through the window.
	"@maple/http/errors/AlertValidationError": (error: AlertValidationError) =>
		Effect.fail(new McpInvalidInputError({ message: error.message, parameter: "silence_id" })),
	"@maple/http/errors/AlertForbiddenError": failWith("manage_alert_silence"),
	"@maple/http/errors/AlertPersistenceError": failWith("manage_alert_silence"),
}
