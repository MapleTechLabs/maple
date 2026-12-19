import { expect, it } from "@effect/vitest"
import { Schema } from "effect"
import { InvestigationId, IsoDateTimeString } from "@maple/primitives"
import {
	InvestigationAgentUnavailableError,
	InvestigationAutomationDisabledError,
	InvestigationDataCorruptionError,
	InvestigationNotFoundError,
	InvestigationPersistenceError,
	InvestigationQuotaError,
	InvestigationRejectedError,
	InvestigationStartFailedError,
	InvestigationValidationError,
} from "../investigations"

const retryableAt = Schema.decodeSync(IsoDateTimeString)("2026-08-12T00:00:00.000Z")
const investigationId = Schema.decodeSync(InvestigationId)("00000000-0000-0000-0000-000000000000")

it("investigation public errors", () => {
	// preserves each unique domain tag in the public envelope
	const errors = [
		new InvestigationPersistenceError({ message: "db failed" }),
		new InvestigationValidationError({ message: "invalid" }),
		new InvestigationNotFoundError({ message: "missing" }),
		new InvestigationQuotaError({
			message: "quota",
			dimension: "runs",
			limit: 10,
			retryableAt,
		}),
		new InvestigationAutomationDisabledError({ message: "disabled" }),
		new InvestigationAgentUnavailableError({ message: "agent unavailable" }),
		new InvestigationStartFailedError({ message: "start failed" }),
		new InvestigationRejectedError({ message: "rejected", status: 401 }),
		new InvestigationDataCorruptionError({
			message: "invalid stored trace id",
			investigationId,
			field: "report.trace_id",
			value: "invalid",
		}),
	] as const

	for (const error of errors) {
		expect.soft(error.error._tag).toBe(error._tag)
	}

	// derives retry and recovery from the semantic tag
	const disabled = new InvestigationAutomationDisabledError({ message: "disabled" })
	expect.soft(disabled.error.retryable).toBe(false)
	expect.soft(disabled.error.recovery).toBe("none")

	const unavailable = new InvestigationAgentUnavailableError({ message: "agent unavailable" })
	expect.soft(unavailable.error.retryable).toBe(true)
	expect.soft(unavailable.error.recovery).toBe("retry")

	const rejected = new InvestigationRejectedError({ message: "rejected", status: 401 })
	expect.soft(rejected.error.retryable).toBe(false)
	expect.soft(rejected.error.recovery).toBe("reconnect")

	// uses tag-owned codes and retains the absolute quota reset
	const persistence = new InvestigationPersistenceError({ message: "private db url" })
	expect.soft(persistence.error.code).toBe("investigations_unavailable")
	expect.soft(persistence.error.message).not.toContain("private db url")

	const quota = new InvestigationQuotaError({
		message: "quota",
		dimension: "passes",
		limit: 90,
		retryableAt,
	})
	expect.soft(quota.error.retry_at).toBe("2026-08-12T00:00:00.000Z")
})
