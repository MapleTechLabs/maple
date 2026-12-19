import { describe, expect, it } from "vitest"
import {
	markFingerprintResolved,
	MAX_FINGERPRINT_ENTRIES,
	parseFingerprints,
	serializeFingerprints,
	shouldReopen,
	upsertFingerprintEntry,
	type IncidentFingerprintEntry,
} from "./consolidation"
import { Array as Arr, Option } from "effect"

const nowMs = Date.parse("2026-06-12T12:00:00Z")

const entry = (overrides: Partial<IncidentFingerprintEntry> = {}): IncidentFingerprintEntry => ({
	fingerprintHash: "fp1",
	errorIssueId: null,
	detectorKey: "error_spike:production:fp1",
	openedValue: 14,
	lastValue: 14,
	severity: "warning",
	attachedAt: nowMs,
	resolvedAt: null,
	...overrides,
})

const incidentRow = (overrides: Partial<Parameters<typeof parseFingerprints>[0]> = {}) => ({
	detectorKey: "error_spike:production:fp1",
	fingerprintHash: "fp1" as string | null,
	errorIssueId: "issue_1" as string | null,
	severity: "warning" as const,
	openedValue: 14,
	lastObservedValue: 20,
	firstTriggeredAt: nowMs - 10 * 60 * 1000,
	fingerprintsJson: "[]",
	...overrides,
})

describe("parseFingerprints", () => {
	it("tolerates malformed JSON by reseeding", () => {
		const entries = parseFingerprints(incidentRow({ fingerprintsJson: "{not json" }))
		expect(entries).toHaveLength(1)
		expect(Option.getOrThrow(Arr.head(entries)).fingerprintHash).toBe("fp1")
	})
})

describe("upsertFingerprintEntry", () => {
	it("appends new fingerprints up to the cap", () => {
		const full = Array.from({ length: MAX_FINGERPRINT_ENTRIES }, (_, i) =>
			entry({ fingerprintHash: `fp${i}` }),
		)
		const next = upsertFingerprintEntry(full, entry({ fingerprintHash: "overflow" }))
		expect(next).toHaveLength(MAX_FINGERPRINT_ENTRIES)
		expect(Arr.some(next, (e) => e.fingerprintHash === "overflow")).toBe(false)
		// Updates to entries already inside the cap still apply.
		const updated = upsertFingerprintEntry(full, entry({ fingerprintHash: "fp0", lastValue: 7 }))
		expect(
			Option.getOrUndefined(Arr.findFirst(updated, (e) => e.fingerprintHash === "fp0"))!.lastValue,
		).toBe(7)
	})

	it("round-trips through serialize/parse", () => {
		const entries = [entry(), entry({ fingerprintHash: "fp2", severity: "critical" })]
		const parsed = parseFingerprints(incidentRow({ fingerprintsJson: serializeFingerprints(entries) }))
		expect(parsed).toEqual(entries)
	})
})

describe("markFingerprintResolved", () => {
	it("keeps a consolidated incident active until every fingerprint recovers", () => {
		const attached = [entry(), entry({ fingerprintHash: "fp2" })]
		const oneRecovered = markFingerprintResolved(attached, "fp1", nowMs)
		expect(Arr.some(oneRecovered, (candidate) => candidate.resolvedAt === null)).toBe(true)

		const allRecovered = markFingerprintResolved(oneRecovered, "fp2", nowMs + 5 * 60 * 1000)
		expect(Arr.every(allRecovered, (candidate) => candidate.resolvedAt !== null)).toBe(true)
	})
})

describe("shouldReopen", () => {
	const resolved = (reason: "returned_to_baseline" | "no_data" | "manual") => ({
		status: "resolved" as const,
		resolveReason: reason,
	})

	it("never reopens a manual resolve", () => {
		expect(shouldReopen(resolved("manual"), nowMs - 5 * 60 * 1000, nowMs)).toBe(false)
	})
})
