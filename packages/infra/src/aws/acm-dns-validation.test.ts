import { describe, expect, it } from "vitest"
import { AcmValidationError, singleValidationRecord } from "./acm-dns-validation.ts"

describe("singleValidationRecord", () => {
	it("extracts the single deduplicated CNAME and strips the trailing dot from its name", () => {
		const record = singleValidationRecord([
			{
				DomainName: "ingest.maple.dev",
				ValidationMethod: "DNS",
				ResourceRecord: {
					Name: "_abc123.ingest.maple.dev.",
					Type: "CNAME",
					Value: "_xyz789.acm-validations.aws.",
				},
			},
		])
		expect(record).toEqual({
			name: "_abc123.ingest.maple.dev",
			content: "_xyz789.acm-validations.aws.",
		})
	})

	it("fails with AcmValidationError when ACM has no validation records or multiple distinct records", () => {
		expect(() => singleValidationRecord([])).toThrow(AcmValidationError)
		expect(() =>
			singleValidationRecord([
				{
					DomainName: "a.maple.dev",
					ResourceRecord: {
						Name: "_a.a.maple.dev.",
						Type: "CNAME",
						Value: "_va.acm-validations.aws.",
					},
				},
				{
					DomainName: "b.maple.dev",
					ResourceRecord: {
						Name: "_b.b.maple.dev.",
						Type: "CNAME",
						Value: "_vb.acm-validations.aws.",
					},
				},
			]),
		).toThrow(AcmValidationError)
	})
})
