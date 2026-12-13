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
// host of `http.url`, and `url.authority` last, each without userinfo, port or IPv6 brackets, so
// one host is one target however the span spells it. `peer.service` is the weakest signal on
// purpose: it names the target only for a span with no messaging, rpc or host attribute, which is
// the span a hand-written `peer.service` produces. Two signals are stronger still and live
// elsewhere: a database system sends the span to the database edges, and a child Server span in
// another service makes it a service edge. The read hides such an `http` target through
// `EXTERNAL_TARGET_HOST_SQL`, the same host the name is built from.
import { Array as Arr, Record as Rec } from "effect"
import { RPC_SYSTEM_ALIASES } from "../semconv"
import { MESSAGING_DESTINATION_SQL } from "./semconv-renames"

const attr = (key: string) => `SpanAttributes['${key}']`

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
 * `rpc.service`: the service is everything before the last slash. Empty for a bare method, and
 * for JSON-RPC, whose methods (`tools/call`) are namespaced with a slash and name no service.
 */
const RPC_METHOD_SERVICE_SQL = String.raw`if(lower(${RPC_SYSTEM_RAW_SQL}) = 'jsonrpc', '', extract(${attr("rpc.method")}, '^/?(.+)/[^/]*$'))`

/**
 * The host of an authority (`user@host:port`): no userinfo, port or IPv6 brackets, so it equals
 * what `server.address` carries. A value the pattern does not match is kept whole, which is what
 * leaves a bare IPv6 address (`2001:db8::1`) alone instead of reading its last group as a port.
 */
const authorityHostSql = (authority: string): string =>
	String.raw`replaceRegexpOne(${authority}, '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2')`

/** The host of an absolute URL: no scheme, userinfo, port, brackets, path or query. */
const urlHostSql = (url: string): string =>
	authorityHostSql(String.raw`extract(${url}, '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]*)')`)

const IS_MESSAGING_SQL = `(${MESSAGING_DESTINATION_SQL} != '' OR ${attr("messaging.system")} != '')`
const IS_RPC_SQL = `(${attr("rpc.service")} != '' OR ${RPC_SYSTEM_RAW_SQL} != '')`

/** Host candidates, strongest first. Each is empty when its attribute names no host. */
const HOST_CANDIDATES_SQL = [
	attr("server.address"),
	attr("net.peer.name"),
	authorityHostSql(attr("http.host")),
	urlHostSql(attr("url.full")),
	urlHostSql(attr("http.url")),
	authorityHostSql(attr("url.authority")),
] as const

// `multiIf`, not `coalesce`: it stops at the first branch that matches, so a span with
// `server.address` (nearly all of them) never runs the URL patterns.
const hostOrElseSql = (fallback: string): string =>
	`multiIf(
              ${Arr.join(
					Arr.map(HOST_CANDIDATES_SQL, (host) => `${host} != '', ${host}`),
					",\n              ",
				)},
              ${fallback})`

/**
 * The host a span calls, empty when no attribute carries one. The target name uses it, and so
 * does the address lookup that hides a call a traced service answers: one text, so they agree.
 */
export const EXTERNAL_TARGET_HOST_SQL = hostOrElseSql("''")

/** `peer.service` is hand-written: padding is not part of the name, and blanks name nothing. */
const HOST_OR_PEER_SQL = hostOrElseSql(`trimBoth(${attr("peer.service")})`)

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

/** Span attributes a host is read from, in `HOST_CANDIDATES_SQL` order. */
const HOST_ATTRIBUTE_KEYS = [
	"server.address",
	"net.peer.name",
	"http.host",
	"url.full",
	"http.url",
	"url.authority",
] as const

const anyPresentSql = (keys: ReadonlyArray<string>, separator: string): string =>
	Arr.join(
		Arr.map(keys, (key) => `${attr(key)} != ''`),
		separator,
	)

/** True for a span that carries a host attribute: the prefilter for `EXTERNAL_TARGET_HOST_SQL`. */
export const EXTERNAL_TARGET_HOST_PRESENT_SQL = `(${anyPresentSql(HOST_ATTRIBUTE_KEYS, " OR ")})`

/** Span attributes any of which can name a target: a cheap prefilter before the name is derived. */
const TARGET_ATTRIBUTE_KEYS = [
	...HOST_ATTRIBUTE_KEYS,
	"peer.service",
	"messaging.system",
	"rpc.service",
	"rpc.system.name",
	"rpc.system",
] as const

/** True for a span that carries at least one attribute a target can be named from. */
export const EXTERNAL_TARGET_PRESENT_SQL = `(
               ${anyPresentSql(TARGET_ATTRIBUTE_KEYS, "\n            OR ")}
            OR ${MESSAGING_DESTINATION_SQL} != ''
          )`
