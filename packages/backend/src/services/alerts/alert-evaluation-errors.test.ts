import { describe, expect, it } from "@effect/vitest"
import { AlertValidationError, QueryEngineValidationError, RawSqlValidationError } from "@maple/domain/http"
import { evaluationErrorKind, evaluationErrorMessage } from "./alert-evaluation-errors"

describe("evaluationErrorKind", () => {
	it("calls a query the author has to fix invalid", () => {
		expect(
			evaluationErrorKind(new RawSqlValidationError({ code: "DisallowedFunction", message: "bad" })),
		).toBe("invalid_query")
		expect(evaluationErrorKind(new AlertValidationError({ message: "bad", details: [] }))).toBe(
			"invalid_query",
		)
	})
})

describe("evaluationErrorMessage", () => {
	it("tells the author why their query is invalid, not only that it is", () => {
		const error = new QueryEngineValidationError({
			message: "Invalid raw SQL alert query",
			details: ["Raw SQL alert queries must return a column named value."],
		})
		expect(evaluationErrorMessage(error)).toBe(
			"Invalid raw SQL alert query: Raw SQL alert queries must return a column named value.",
		)
	})
})
