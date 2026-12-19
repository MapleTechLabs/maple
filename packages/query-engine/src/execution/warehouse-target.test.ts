import { describe, expect, it } from "vitest"
import { warehouseTargetIdentity } from "./backend"

/**
 * These values decide which service-map DB node a query span lands on. The read
 * side keys a node on `(db.system.name, db.namespace)` and falls back to
 * `server.address` when there is no namespace — so a query span only merges with
 * the ingest gateway's writes to the same warehouse if BOTH sides produce the
 * identical string. They previously produced nothing at all here, which is why
 * `alerting` reading Tinybird showed up as a second, nameless "tinybird" node
 * next to the `api.tinybird.co` one the gateway writes to.
 */
describe("warehouseTargetIdentity", () => {
	it("uses the database as the namespace on ClickHouse-protocol backends", () => {
		expect(
			warehouseTargetIdentity({
				kind: "clickhouse",
				url: "https://ch.superwall.dev:8443",
				username: "u",
				password: "p",
				database: "default",
			}),
		).toEqual({ namespace: "default", address: "ch.superwall.dev:8443" })
	})

	it("survives a malformed URL rather than throwing on a hot path", () => {
		expect(warehouseTargetIdentity({ kind: "tinybird", host: "not a url", token: "t" }).address).toBe(
			"not a url",
		)
	})
})
