import { RPC_SYSTEM_ALIASES } from "@maple/domain/semconv"
import { DB_SYSTEM_ALIASES, HYPERDRIVE_DB_NAMESPACE } from "@maple/domain/tinybird/db-query-shape-sql"
import { quoteWhereValue } from "@maple/domain/where-clause"
import { Array as Arr, Record as Rec, String as Str } from "effect"

export type DependencyDrillKind = "service" | "database" | "messaging" | "rpc" | "http"

/** One clause as it is, several as an `(a OR b)` group. */
const anyOf = (clauses: Arr.NonEmptyReadonlyArray<string>): string =>
	clauses.length === 1 ? Arr.headNonEmpty(clauses) : `(${Arr.join(clauses, " OR ")})`

/** `key = value` under the current system name and every older value the rollups fold into it. */
const systemClause = (key: string, aliases: Readonly<Record<string, string>>, current: string): string => {
	const older = Arr.map(
		Arr.filter(Rec.toEntries(aliases), ([, name]) => name === current),
		([alias]) => alias,
	)
	return anyOf(Arr.map(Arr.prepend(older, current), (value) => `${key} = ${quoteWhereValue(value)}`))
}

/**
 * Where-clause that drills from a dependency edge to the spans behind it.
 *
 * The traces page filters root spans unless `root_only = false`, and a client
 * span is almost never a root, so every drill opens the span-level list. There
 * is no span-kind filter (a `SpanKind = ...` clause becomes a span-attribute
 * filter that matches nothing). The query engine reads a key under every semconv
 * spelling (`rpc.system` and `rpc.system.name`; `server.address`, `net.peer.name`,
 * `http.host` and `url.authority`; `url.full` and `http.url`), so one key stands
 * for all of them here. Values are not aliased there, so a system the rollups
 * rename (`postgres` to `postgresql`, `apache_dubbo` to `dubbo`) is matched
 * under each value a span may still carry.
 *
 * Targets mirror how the edge rollups name them (`external-edge-sql.ts`):
 *
 * - http: the host, from the address keys, a `host:port` value or a URL, else
 *   `peer.service`. The grammar has no prefix match, so the port and URL forms
 *   use `contains` and can also match a longer host that ends or starts alike.
 * - rpc: `rpc.service`, else the service part of `rpc.method` (`Service/Method`),
 *   else the system. JSON-RPC methods contain a slash and name no service.
 * - messaging: the destination, else the system.
 * - database: the system and the database's name, else its address. A Hyperdrive row
 *   stands for many opaque names, so it opens the system's spans.
 *
 * An edge named after its system holds the spans that name nothing else, plus
 * any whose destination or service is literally that name, so the drill matches
 * both and nothing else of the system.
 */
export function dependencyDrillWhereClause(
	kind: DependencyDrillKind,
	target: string,
	system: string,
): string {
	const value = quoteWhereValue(target)
	const namedBySystem = system !== "" && system === target
	const spans = (...clauses: string[]) => Arr.join(["root_only = false", ...clauses], " AND ")
	switch (kind) {
		case "service":
			return spans(`server.address contains ${value}`)
		case "database":
			return spans(
				systemClause("db.system.name", DB_SYSTEM_ALIASES, system),
				...(target === "" || target === HYPERDRIVE_DB_NAMESPACE
					? []
					: [`(db.namespace = ${value} OR server.address = ${value})`]),
			)
		case "messaging":
			return namedBySystem
				? spans(
						`messaging.system = ${value}`,
						`(messaging.destination.name = ${value} OR messaging.destination.name !exists)`,
					)
				: spans(`messaging.destination.name = ${value}`)
		case "rpc": {
			const slashNamesService = system !== "jsonrpc"
			if (!namedBySystem)
				return spans(
					slashNamesService
						? `(rpc.service = ${value} OR rpc.method contains ${quoteWhereValue(`${target}/`)})`
						: `rpc.service = ${value}`,
				)
			return spans(
				systemClause("rpc.system", RPC_SYSTEM_ALIASES, system),
				`(rpc.service = ${value} OR rpc.service !exists)`,
				...(slashNamesService ? [`rpc.method !contains "/"`] : []),
			)
		}
		case "http": {
			// A URL and a `host:port` value write an IPv6 host in brackets; the target has none.
			const host = Str.includes(":")(target) ? `[${target}]` : target
			return spans(
				anyOf([
					`server.address = ${value}`,
					`http.host contains ${quoteWhereValue(`${host}:`)}`,
					`url.full contains ${quoteWhereValue(`://${host}`)}`,
					`peer.service = ${value}`,
				]),
			)
		}
	}
}
