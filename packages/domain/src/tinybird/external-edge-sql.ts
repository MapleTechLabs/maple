// SQL for the target of a Client or Producer span that calls something other than a database:
// what kind of target it is, which system, and its name. Literal SQL rather than DSL nodes: the
// same text is the body of `service_external_edges_hourly_mv`, its frozen migration DDL and the
// raw branch of `serviceExternalEdgesSQL`, so a span lands on one target in every tier.
//
// The fragments read the raw `traces` column `SpanAttributes`.
//
// Precedence, strongest first. A span is one kind of target, and its name comes from that kind:
//
//   1. messaging   `messaging.destination.name` (or `messaging.destination`), else `messaging.system`
//   2. rpc         `rpc.service`, else the service part of `rpc.method`, else the rpc system
//   3. http, other the host, else `peer.service`
//
// The host is `server.address`, then `net.peer.name`, `http.host`, the host of `url.full`, the
// host of `http.url`, and `url.authority` last. `peer.service` is the weakest signal on purpose:
// it names the target only for a span with no messaging, rpc or host attribute, which is the span
// a hand-written `peer.service` produces. Two signals are stronger still and live elsewhere: a
// database system sends the span to the database edges, and a child Server span in another service
// makes it a service edge, which the read drops from this list.
import { Array as Arr, Record as Rec } from "effect"
import { MESSAGING_DESTINATION_SQL } from "./semconv-renames"

const attr = (key: string) => `SpanAttributes['${key}']`

/**
 * `rpc.system` values the current `rpc.system.name` renamed, keyed by the old value. Without
 * the alias an rpc target is two rows while a fleet runs both SDK generations.
 */
export const RPC_SYSTEM_ALIASES = {
	apache_dubbo: "dubbo",
	connect_rpc: "connectrpc",
} as const

const RPC_SYSTEM_ALIAS_ENTRIES = Rec.toEntries(RPC_SYSTEM_ALIASES)

const sqlStringList = (values: ReadonlyArray<string>) =>
	`[${Arr.join(
		Arr.map(values, (value) => `'${value}'`),
		", ",
	)}]`

/** One value per rpc system. Applied on write and on read, like `canonicalDbSystemSql`. */
export const canonicalRpcSystemSql = (system: string): string =>
	`transform(${system}, ${sqlStringList(Arr.map(RPC_SYSTEM_ALIAS_ENTRIES, ([alias]) => alias))}, ${sqlStringList(Arr.map(RPC_SYSTEM_ALIAS_ENTRIES, ([, current]) => current))})`

const RPC_SYSTEM_RAW_SQL = `coalesce(nullIf(${attr("rpc.system.name")}, ''), ${attr("rpc.system")})`
const RPC_SYSTEM_SQL = canonicalRpcSystemSql(RPC_SYSTEM_RAW_SQL)

/**
 * The current rpc semconv folds the service into `rpc.method` (`shop.Cart/AddItem`) and drops
 * `rpc.service`: the service is everything before the last slash. Empty for a bare method.
 */
const RPC_METHOD_SERVICE_SQL = String.raw`extract(${attr("rpc.method")}, '^/?(.+)/[^/]*$')`

/** The host of an absolute URL: no scheme, userinfo, port, path or query. */
const urlHostSql = (url: string): string =>
	String.raw`extract(${url}, '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#@]*@)?(\\[[^\\]]*\\]|[^/?#:]+)')`

const IS_MESSAGING_SQL = `(${MESSAGING_DESTINATION_SQL} != '' OR ${attr("messaging.system")} != '')`
const IS_RPC_SQL = `(${attr("rpc.service")} != '' OR ${RPC_SYSTEM_RAW_SQL} != '')`

// `multiIf`, not `coalesce`: it stops at the first branch that matches, so a span with
// `server.address` (nearly all of them) never runs the URL patterns.
const HOST_OR_PEER_SQL = `multiIf(
              ${attr("server.address")} != '', ${attr("server.address")},
              ${attr("net.peer.name")} != '', ${attr("net.peer.name")},
              ${attr("http.host")} != '', ${attr("http.host")},
              ${urlHostSql(attr("url.full"))} != '', ${urlHostSql(attr("url.full"))},
              ${urlHostSql(attr("http.url"))} != '', ${urlHostSql(attr("http.url"))},
              ${attr("url.authority")} != '', ${attr("url.authority")},
              ${attr("peer.service")})`

/** `'messaging' | 'rpc' | 'http'`. */
export const EXTERNAL_TARGET_TYPE_SQL = `multiIf(
            ${IS_MESSAGING_SQL}, 'messaging',
            ${IS_RPC_SQL}, 'rpc',
            'http'
          )`

/** The messaging or rpc system; empty for an http target. */
export const EXTERNAL_TARGET_SYSTEM_SQL = `multiIf(
            ${IS_MESSAGING_SQL}, ${attr("messaging.system")},
            ${IS_RPC_SQL}, ${RPC_SYSTEM_SQL},
            ''
          )`

/** The target's name. Empty when the span names nothing, and such a span is no edge. */
export const EXTERNAL_TARGET_NAME_SQL = `multiIf(
            ${IS_MESSAGING_SQL},
              if(${MESSAGING_DESTINATION_SQL} != '', ${MESSAGING_DESTINATION_SQL}, ${attr("messaging.system")}),
            ${IS_RPC_SQL},
              multiIf(
                ${attr("rpc.service")} != '', ${attr("rpc.service")},
                ${RPC_METHOD_SERVICE_SQL} != '', ${RPC_METHOD_SERVICE_SQL},
                ${RPC_SYSTEM_SQL}),
            ${HOST_OR_PEER_SQL}
          )`

/** Span attributes any of which can name a target: a cheap prefilter before the name is derived. */
const TARGET_ATTRIBUTE_KEYS = [
	"server.address",
	"net.peer.name",
	"http.host",
	"url.full",
	"http.url",
	"url.authority",
	"peer.service",
	"messaging.system",
	"rpc.service",
	"rpc.system.name",
	"rpc.system",
] as const

/** True for a span that carries at least one attribute a target can be named from. */
export const EXTERNAL_TARGET_PRESENT_SQL = `(
               ${Arr.join(
					Arr.map(TARGET_ATTRIBUTE_KEYS, (key) => `${attr(key)} != ''`),
					"\n            OR ",
				)}
            OR ${MESSAGING_DESTINATION_SQL} != ''
          )`
