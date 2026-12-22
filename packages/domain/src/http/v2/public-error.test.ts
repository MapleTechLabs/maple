import { describe, expect, it } from "@effect/vitest"
import { Schema } from "effect"
import { ApiKeyId, OrgId } from "@maple/primitives"
import { publicHttpErrorPolicy } from "../error-policy"
import { AlertDeliveryError, AlertDeliveryRejectedError, AlertValidationError } from "../alerts"
import { ApiKeyNotFoundError, ApiKeyPersistenceError } from "../api-keys"
import { OrganizationWrongRegionError } from "../current-tenant"
import { IngestKeyEncryptionError } from "../ingest-keys"
import {
	QueryEngineExecutionError,
	QueryEngineResultMismatchError,
	QueryEngineTimeoutError,
	QueryEngineValidationError,
} from "../query-engine"
import {
	WarehouseMalformedQueryError,
	WarehouseQuotaExceededError,
	WarehouseResultDecodeError,
	WarehouseScopeError,
	WarehouseSchemaDriftError,
	WarehouseUpstreamError,
	WarehouseValidationError,
} from "../warehouse-errors"
import { publicError } from "./public-error"

const keyId = Schema.decodeSync(ApiKeyId)("0f8fad5b-d9cb-469f-a165-70867728950e")

describe("HttpTaggedError public body", () => {
	it("encodes the original error directly with its exact tag", () => {
		const error = new ApiKeyNotFoundError({ keyId, message: `missing ${keyId}` })
		const encoded = Schema.encodeSync(publicError(ApiKeyNotFoundError))(error)

		expect(encoded.error._tag).toBe(error._tag)
		expect(encoded.error.type).toBe("not_found_error")
		expect(encoded.error.code).toBe("api_key_not_found")
		expect(publicHttpErrorPolicy(error).status).toBe(404)
	})

	it("publishes a delivery failure's provider status while keeping the cause and message redacted", () => {
		const error = new AlertDeliveryRejectedError({
			message: "POST https://hooks.example.com/T0/secret-token returned 405: method not allowed",
			destinationType: "webhook",
			providerStatus: 405,
			providerErrorCode: "method_not_allowed",
			cause: { body: "response body with secret-token" },
		})
		const wire = JSON.stringify(
			Schema.encodeSync(Schema.toCodecJson(publicError(AlertDeliveryRejectedError)))(error),
		)
		const decoded = JSON.parse(wire)

		expect(decoded.error.details).toEqual({
			provider_status: 405,
			provider_error_code: "method_not_allowed",
		})
		expect(decoded.error.message).toBe("The alert provider rejected the request.")
		expect(wire).not.toContain("secret-token")
		expect(wire).not.toContain("webhook")
	})

	it("names the organization's region on a wrong-region refusal", () => {
		const error = new OrganizationWrongRegionError({
			message: "This organization lives in the EU region.",
			orgId: Schema.decodeSync(OrgId)("org_eu"),
			orgRegion: "eu",
			region: "us",
		})
		const decoded = JSON.parse(
			JSON.stringify(
				Schema.encodeSync(Schema.toCodecJson(publicError(OrganizationWrongRegionError)))(error),
			),
		)

		expect(decoded.error.code).toBe("organization_wrong_region")
		expect(decoded.error.details).toEqual({ org_region: "eu" })
	})

	it("omits details when the provider gave no status", () => {
		const error = new AlertDeliveryError({ message: "fetch failed: ECONNRESET" })
		const encoded = Schema.encodeSync(publicError(AlertDeliveryError))(error)

		expect(encoded.error.details).toBeUndefined()
	})

	it("says why a validation failed, without repeating a reason or publishing the cause", () => {
		const headline = new QueryEngineValidationError({
			message: "Invalid raw SQL alert query",
			details: [
				"Raw SQL alert queries must return a column named value.",
				"Raw SQL alert queries must return a column named value.",
			],
		})
		const stated = new AlertValidationError({
			message: "Invalid alert rule: name is required",
			details: ["name is required"],
			cause: new Error("postgres://secret"),
		})

		expect(Schema.encodeSync(publicError(QueryEngineValidationError))(headline).error.message).toBe(
			"Invalid raw SQL alert query: Raw SQL alert queries must return a column named value.",
		)
		expect(stated.error.message).toBe("Invalid alert rule: name is required")
		expect(JSON.stringify(stated.error)).not.toContain("secret")
	})

	it("redacts private internal messages", () => {
		const error = new ApiKeyPersistenceError({
			message: "postgres://user:secret@internal SELECT * FROM api_keys",
		})

		expect(JSON.stringify(error.error)).not.toContain("postgres://")
		expect(error.error._tag).toBe("@maple/http/errors/ApiKeyPersistenceError")
		expect(publicHttpErrorPolicy(error).status).toBe(503)
	})

	it("keeps Maple defects distinct from dependency outages", () => {
		const error = new IngestKeyEncryptionError({ message: "KMS key material leaked here" })

		expect(error.error._tag).toBe(error._tag)
		expect(error.error.code).toBe("ingest_key_encryption_failed")
		expect(error.error.message).not.toContain(error.message)
		expect(publicHttpErrorPolicy(error).status).toBe(500)
	})

	it("preserves warehouse validation, quota, outage, and Maple-fault statuses", () => {
		const validation = new WarehouseValidationError({
			pipeName: "sqlQuery",
			message: "start_time is after end_time",
		})
		const quota = new WarehouseQuotaExceededError({
			pipeName: "listTraces",
			message: "TIMEOUT_EXCEEDED",
			setting: "max_execution_time",
		})
		const upstream = new WarehouseUpstreamError({
			pipeName: "listTraces",
			message: "521 error",
			upstreamStatus: 521,
		})
		const malformed = new WarehouseMalformedQueryError({
			pipeName: "traces_timeseries",
			message: "NO_COMMON_TYPE",
		})
		const scope = new WarehouseScopeError({
			pipeName: "compiledQuery",
			message: "missing tenant scope",
		})

		expect(publicHttpErrorPolicy(validation).status).toBe(400)
		expect(publicHttpErrorPolicy(quota).status).toBe(429)
		expect(publicHttpErrorPolicy(upstream).status).toBe(503)
		expect(publicHttpErrorPolicy(malformed).status).toBe(500)
		expect(publicHttpErrorPolicy(scope).status).toBe(500)
		expect(scope.error.message).not.toContain("missing tenant scope")
	})

	it("owns warehouse remediation copy without exposing diagnostics", () => {
		const error = new WarehouseSchemaDriftError({
			pipeName: "service_overview",
			message: "Unknown column SecretCustomerColumn",
		})

		expect(error.error.message).toContain("schema apply")
		expect(error.error.message).not.toContain("SecretCustomerColumn")
		expect(publicHttpErrorPolicy(error).status).toBe(502)
	})

	it("distinguishes cluster schema drift from Maple result decoding failures", () => {
		const error = new WarehouseResultDecodeError({
			pipeName: "service_overview",
			message: "Secret wire-format mismatch",
		})

		expect(error.error).toMatchObject({
			_tag: "@maple/http/errors/WarehouseResultDecodeError",
			code: "warehouse_result_decode_failed",
			recovery: "contact_support",
		})
		expect(error.error.message).not.toContain("Secret wire-format mismatch")
	})

	it("serializes query-engine failures directly", () => {
		const validation = new QueryEngineValidationError({ message: "invalid aggregation", details: [] })
		const execution = new QueryEngineExecutionError({ message: "execution failed" })
		const timeout = new QueryEngineTimeoutError({ message: "timed out" })
		const mismatch = new QueryEngineResultMismatchError({
			message: "expected timeseries, got scalar",
			expectedKind: "timeseries",
			actualKind: "scalar",
		})

		expect(publicHttpErrorPolicy(validation).status).toBe(400)
		expect(publicHttpErrorPolicy(execution).status).toBe(502)
		expect(publicHttpErrorPolicy(timeout).status).toBe(504)
		expect(publicHttpErrorPolicy(mismatch).status).toBe(500)
	})
})
