import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildTestTracePayload, inferServiceName } from "./setup-tools"

const withTempDir = (run: (dir: string) => void) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "maple-setup-tools-"))
	try {
		run(dir)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

describe("inferServiceName", () => {
	test("strips npm scope from package.json name", () => {
		withTempDir((dir) => {
			writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@acme/payments-api" }))
			expect(inferServiceName(dir)).toBe("payments-api")
		})
	})

	test("reads pyproject.toml, Cargo.toml, and go.mod", () => {
		withTempDir((dir) => {
			writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "billing-worker"\n')
			expect(inferServiceName(dir)).toBe("billing-worker")
		})
		withTempDir((dir) => {
			writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "ingest-gateway"\n')
			expect(inferServiceName(dir)).toBe("ingest-gateway")
		})
		withTempDir((dir) => {
			writeFileSync(path.join(dir, "go.mod"), "module github.com/acme/orders-svc\n")
			expect(inferServiceName(dir)).toBe("orders-svc")
		})
	})

	test("falls back to directory basename", () => {
		withTempDir((dir) => {
			expect(inferServiceName(dir)).toBe(path.basename(dir))
		})
	})
})

describe("buildTestTracePayload", () => {
	test("emits a valid 2-span parent/child OTLP trace payload", () => {
		const { traceId, payload } = buildTestTracePayload("checkout-api")
		expect(traceId).toMatch(/^[0-9a-f]{32}$/)
		expect(payload.resourceSpans).toHaveLength(1)
		const resource = payload.resourceSpans[0]?.resource
		expect(resource?.attributes).toEqual([
			{ key: "service.name", value: { stringValue: "checkout-api" } },
		])
		const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
		expect(spans).toHaveLength(2)
		expect(spans[0]?.traceId).toBe(traceId)
		expect(spans[1]?.traceId).toBe(traceId)
		expect(spans[1]?.parentSpanId).toBe(spans[0]?.spanId)
	})
})
