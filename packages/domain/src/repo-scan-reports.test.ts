import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import gitleaksReport from "../fixtures/repo-scan-gitleaks.json" with { type: "json" }
import trivyReport from "../fixtures/repo-scan-trivy.json" with { type: "json" }
import {
	MAX_FINDINGS_PER_KIND,
	parseMisconfigurationReport,
	parseSecretReport,
	secretSeverity,
	trivySeverity,
} from "./repo-scan-reports"

// Both fixtures are real output: gitleaks 8.30.1 `--redact` and Trivy 0.76.2 `config`, run offline
// over a repository with a fake AWS key in a deleted file and a Terraform file with a public bucket.

// Built from pieces so this file holds no key a scanner would flag.
const FAKE_KEY = Arr.join(["AKIA", "ZQ3DRSTUVWXY7ABC"], "")

describe("parseSecretReport", () => {
	it.effect("reads gitleaks findings with where they were committed", () =>
		Effect.gen(function* () {
			const report = yield* parseSecretReport(`full\n${JSON.stringify(gitleaksReport)}`)
			expect(report.mode).toBe("full")
			expect(report.total).toBe(2)
			const aws = Option.getOrUndefined(
				Arr.findFirst(report.findings, (finding) => finding.ruleId === "aws-access-token"),
			)
			expect(aws).toMatchObject({
				severity: "critical",
				filePath: "config.ini",
				startLine: 1,
				endLine: 1,
				commitSha: "1a8482839377fe69328e9d260bb288eb33c63267",
				fingerprint: "1a8482839377fe69328e9d260bb288eb33c63267:config.ini:aws-access-token:1",
			})
			// 2026-12-01T18:10:32Z
			expect(aws?.authoredAt).toBe(1_796_148_632_000)
			const generic = Option.getOrUndefined(
				Arr.findFirst(report.findings, (finding) => finding.ruleId === "generic-api-key"),
			)
			expect(generic?.severity).toBe("high")
		}),
	)

	it.effect("never carries a secret value, even one that escaped redaction", () =>
		Effect.gen(function* () {
			const leaked = Arr.map(gitleaksReport, (finding) => ({
				...finding,
				Secret: FAKE_KEY,
				Match: `aws_access_key_id = ${FAKE_KEY}`,
			}))
			const report = yield* parseSecretReport(`incremental\n${JSON.stringify(leaked)}`)
			expect(report.mode).toBe("incremental")
			expect(JSON.stringify(report)).not.toContain(FAKE_KEY)
		}),
	)

	it.effect("reads an empty history as no findings", () =>
		Effect.gen(function* () {
			const report = yield* parseSecretReport("incremental\n[]")
			expect(report).toEqual({ mode: "incremental", findings: [], total: 0 })
		}),
	)

	it.effect("refuses output without the mode line", () =>
		Effect.gen(function* () {
			const result = yield* Effect.result(parseSecretReport(JSON.stringify(gitleaksReport)))
			expect(Result.isFailure(result)).toBe(true)
		}),
	)

	it.effect("refuses a report cut short by the output bound", () =>
		Effect.gen(function* () {
			const text = JSON.stringify(gitleaksReport)
			const result = yield* Effect.result(
				parseSecretReport(`full\n${Str.slice(0, text.length / 2)(text)}`),
			)
			expect(Result.isFailure(result)).toBe(true)
		}),
	)

	it.effect("caps the findings it keeps and reports the total", () =>
		Effect.gen(function* () {
			const many = Array.from({ length: MAX_FINDINGS_PER_KIND + 5 }, (_, index) => ({
				...gitleaksReport[0],
				StartLine: index + 1,
				Fingerprint: `x:config.ini:aws-access-token:${index + 1}`,
			}))
			const report = yield* parseSecretReport(`full\n${JSON.stringify(many)}`)
			expect(report.total).toBe(MAX_FINDINGS_PER_KIND + 5)
			expect(report.findings).toHaveLength(MAX_FINDINGS_PER_KIND)
		}),
	)
})

describe("parseMisconfigurationReport", () => {
	it.effect("reads Trivy's failed checks with the resource and lines they failed on", () =>
		Effect.gen(function* () {
			const report = yield* parseMisconfigurationReport(JSON.stringify(trivyReport))
			expect(report.total).toBe(8)
			const publicAcl = Option.getOrUndefined(
				Arr.findFirst(report.findings, (finding) => finding.ruleId === "AWS-0086"),
			)
			expect(publicAcl).toMatchObject({
				title: "S3 Access block should block public ACL",
				severity: "high",
				filePath: "infra/main.tf",
				startLine: 7,
				endLine: 7,
				resourceType: "terraform",
				resource: "aws_s3_bucket_public_access_block.assets",
				resolution: "Enable blocking any PUT calls with a public ACL specified",
				primaryUrl: "https://avd.aquasec.com/misconfig/aws-0086",
			})
		}),
	)

	it.effect("leaves the source lines Trivy quotes out of what it keeps", () =>
		Effect.gen(function* () {
			const report = yield* parseMisconfigurationReport(JSON.stringify(trivyReport))
			expect(JSON.stringify(report)).not.toContain("block_public_acls")
		}),
	)

	it.effect("reads a tree with nothing to check as no findings", () =>
		Effect.gen(function* () {
			const report = yield* parseMisconfigurationReport(JSON.stringify({ SchemaVersion: 2 }))
			expect(report).toEqual({ findings: [], total: 0 })
		}),
	)

	it.effect("skips passing checks", () =>
		Effect.gen(function* () {
			const report = yield* parseMisconfigurationReport(
				JSON.stringify({
					Results: [
						{
							Target: "Dockerfile",
							Type: "dockerfile",
							Misconfigurations: [
								{ ID: "DS-0002", Title: "Image user should not be root", Status: "PASS" },
								{ ID: "DS-0026", Title: "No HEALTHCHECK", Severity: "LOW", Status: "FAIL" },
							],
						},
					],
				}),
			)
			expect(Arr.map(report.findings, (finding) => finding.ruleId)).toEqual(["DS-0026"])
			expect(report.findings[0]?.severity).toBe("low")
		}),
	)
})

describe("severities", () => {
	it("rates a provider-issued credential critical and anything else high", () => {
		expect(secretSeverity("github-pat")).toBe("critical")
		expect(secretSeverity("generic-api-key")).toBe("high")
	})

	it("maps Trivy's severities and anything else to unknown", () => {
		expect(trivySeverity("CRITICAL")).toBe("critical")
		expect(trivySeverity("MEDIUM")).toBe("medium")
		expect(trivySeverity(undefined)).toBe("unknown")
	})
})
