import { describe, expect, it } from "vitest"
import { parseWhereClause } from "../traces/model/advanced-filter-sync"
import { dependencyDrillWhereClause, type DependencyDrillKind } from "./dependency-drill"
import { Array as Arr } from "effect"

const filtersOf = (kind: DependencyDrillKind, target: string, system: string) =>
	parseWhereClause(dependencyDrillWhereClause(kind, target, system))

describe("dependencyDrillWhereClause", () => {
	it("drills a messaging destination on the current key", () => {
		expect(filtersOf("messaging", "orders", "kafka").filters.attributeFilters).toEqual([
			{ key: "messaging.destination.name", value: "orders" },
		])
	})

	// The rollup merges spans whose destination is literally `kafka` into the
	// same edge as the fallback spans, so the drill reaches both halves.
	it("drills both halves of an edge named after its system", () => {
		expect(filtersOf("messaging", "kafka", "kafka").filters.attributeFilters).toEqual([
			{ key: "messaging.system", value: "kafka" },
			{
				key: "messaging.destination.name",
				value: "kafka",
				or: [{ key: "messaging.destination.name", value: "", matchMode: "exists", negated: true }],
			},
		])
	})

	// The current rpc semconv has no `rpc.service`: the service is the part of `rpc.method`
	// before the slash, and the edge is named from either.
	it("drills an rpc service through rpc.service or the service part of rpc.method", () => {
		expect(filtersOf("rpc", "checkout.Cart", "grpc").filters.attributeFilters).toEqual([
			{
				key: "rpc.service",
				value: "checkout.Cart",
				or: [{ key: "rpc.method", value: "checkout.Cart/", matchMode: "contains" }],
			},
		])
	})

	it("drills an edge named after its rpc system to the spans that name no service", () => {
		// Plain clauses parse ahead of groups; all are AND-ed, so the order carries no meaning.
		expect(filtersOf("rpc", "grpc", "grpc").filters.attributeFilters).toEqual([
			{ key: "rpc.system", value: "grpc" },
			{ key: "rpc.method", value: "/", matchMode: "contains", negated: true },
			{
				key: "rpc.service",
				value: "grpc",
				or: [{ key: "rpc.service", value: "", matchMode: "exists", negated: true }],
			},
		])
	})

	// A JSON-RPC method (`tools/call`) is namespaced with a slash and names no service.
	it("keeps slashed methods on a JSON-RPC edge, and reads no service out of them", () => {
		expect(filtersOf("rpc", "jsonrpc", "jsonrpc").filters.attributeFilters).toEqual([
			{ key: "rpc.system", value: "jsonrpc" },
			{
				key: "rpc.service",
				value: "jsonrpc",
				or: [{ key: "rpc.service", value: "", matchMode: "exists", negated: true }],
			},
		])
		expect(filtersOf("rpc", "mcp", "jsonrpc").filters.attributeFilters).toEqual([
			{ key: "rpc.service", value: "mcp" },
		])
	})

	it("matches a renamed rpc system under the value a span still sends", () => {
		expect(filtersOf("rpc", "dubbo", "dubbo").filters.attributeFilters).toContainEqual({
			key: "rpc.system",
			value: "dubbo",
			or: [{ key: "rpc.system", value: "apache_dubbo" }],
		})
	})

	// The edge is named from the first of several attributes, with the port and IPv6 brackets
	// stripped. `server.address` is read under its older keys and `url.full` under `http.url`.
	it("drills an http target through every attribute that can name it", () => {
		expect(filtersOf("http", "api.stripe.test", "").filters.attributeFilters).toEqual([
			{
				key: "server.address",
				value: "api.stripe.test",
				or: [
					{ key: "http.host", value: "api.stripe.test:", matchMode: "contains" },
					{ key: "url.full", value: "://api.stripe.test", matchMode: "contains" },
					{ key: "peer.service", value: "api.stripe.test" },
				],
			},
		])
		expect(filtersOf("http", "2001:db8::1", "").filters.attributeFilters).toEqual([
			{
				key: "server.address",
				value: "2001:db8::1",
				or: [
					{ key: "http.host", value: "[2001:db8::1]:", matchMode: "contains" },
					{ key: "url.full", value: "://[2001:db8::1]", matchMode: "contains" },
					{ key: "peer.service", value: "2001:db8::1" },
				],
			},
		])
	})

	// The edge carries the current system name; spans stored before an SDK upgrade carry an alias.
	it("drills a database under every spelling of its system", () => {
		expect(filtersOf("database", "postgresql", "").filters.attributeFilters).toEqual([
			{
				key: "db.system.name",
				value: "postgresql",
				or: [{ key: "db.system.name", value: "postgres" }],
			},
		])
		expect(filtersOf("database", "microsoft.sql_server", "").filters.attributeFilters).toEqual([
			{
				key: "db.system.name",
				value: "microsoft.sql_server",
				or: [
					{ key: "db.system.name", value: "mssql" },
					{ key: "db.system.name", value: "sqlserver" },
				],
			},
		])
		expect(filtersOf("database", "redis", "").filters.attributeFilters).toEqual([
			{ key: "db.system.name", value: "redis" },
		])
	})

	it("drills a service edge on its address", () => {
		expect(filtersOf("service", "billing", "").filters.attributeFilters).toEqual([
			{ key: "server.address", value: "billing", matchMode: "contains" },
		])
	})

	// A client span is almost never a trace root, and the traces page filters
	// roots unless told otherwise. A dropped clause or a `SpanKind` pseudo-attribute
	// used to leave every drill on an empty or unfiltered list.
	it("opens the span-level list with no dropped clauses or pseudo-attributes", () => {
		for (const [kind, target, system] of [
			["service", "billing", ""],
			["database", "postgresql", ""],
			["database", "microsoft.sql_server", ""],
			["messaging", "orders", "kafka"],
			["messaging", "kafka", "kafka"],
			["rpc", "grpc", "grpc"],
			["rpc", "checkout.Cart", "grpc"],
			["rpc", "dubbo", "dubbo"],
			["rpc", "jsonrpc", "jsonrpc"],
			["http", "api.stripe.test", ""],
			["http", "2001:db8::1", ""],
		] as const) {
			const { filters, warnings } = filtersOf(kind, target, system)
			expect(warnings).toEqual([])
			expect(filters.rootOnly).toBe(false)
			expect(Arr.map(filters.attributeFilters, (f) => f.key)).not.toContain("SpanKind")
		}
	})
})
