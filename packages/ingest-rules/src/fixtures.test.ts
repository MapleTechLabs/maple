import { describe, expect, it } from "vitest"
import dropCases from "../fixtures/drop.json" with { type: "json" }
import parseCases from "../fixtures/parse.json" with { type: "json" }
import redactCases from "../fixtures/redact.json" with { type: "json" }
import { runCase } from "./conformance"
import { Record as Rec } from "effect"

// The same fixtures run in `cargo test` against apps/ingest/src/ingest_rules.rs.

const suites = { drop: dropCases, redact: redactCases, parse: parseCases }

describe("ingest rule conformance", () => {
	it("agrees with the gateway fixtures", () => {
		for (const [kind, cases] of Rec.toEntries(suites)) {
			for (const fixture of cases) {
				expect(runCase(fixture), `${kind}: ${fixture.name}`).toEqual(fixture.expected)
			}
		}
	})
})
