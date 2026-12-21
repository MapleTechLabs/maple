import {
	Number as Num,
	Array as Arr,
	Context,
	Effect,
	Option,
	Predicate,
	Record as Rec,
	Schema,
	SchemaAST,
	String as Str,
} from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import {
	AuditedRead,
	CurrentTenant,
	PublicHttpErrorPolicyTypeId,
	type SessionImpersonation,
	type TenantContext,
} from "@maple/domain/http"
import { redactWholeUrlSecrets } from "@maple/domain/url-redaction"
import type { OrgId } from "@maple/primitives"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import {
	AuditLogService,
	type AuditLogServiceApi,
	currentRequestForensics,
	httpRequestForensics,
} from "./AuditLogService"
import {
	type AuditAttribution,
	type AuditTenant,
	auditAttribution,
	impersonationMetadata,
	originMetadata,
} from "./audit-attribution"

export { type AuditAttribution, type AuditTenant, auditAttribution, impersonationMetadata, originMetadata }

/**
 * Access auditing: who read what. HIPAA's audit-control standard covers every
 * access to protected data, not only changes, so three read surfaces record
 * entries alongside the mutation trail —
 *
 * - HTTP endpoints annotated `AuditedRead` (telemetry, session replays, and the
 *   audit log), wrapped by the auth layers via {@link withAuditedRead};
 * - every MCP tool invocation, from the executor via {@link recordMcpToolAudit};
 * - every raw SQL statement, via {@link recordRawSqlAudit}.
 */

/** Bound on stored request/parameter snapshots — enough to see what was asked for. */
const MAX_SNAPSHOT_CHARS = 2_000

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const httpApiStatus = SchemaAST.resolveAt<number>("httpApiStatus")

/** A JSON rendering of `value` capped at {@link MAX_SNAPSHOT_CHARS}. */
export const snapshot = (value: unknown): string => {
	const text = typeof value === "string" ? value : Option.getOrElse(encodeJson(value), () => "null")
	return text.length > MAX_SNAPSHOT_CHARS ? `${Str.slice(0, MAX_SNAPSHOT_CHARS)(text)}…` : text
}

/** Nesting kept of a tool call's parameters; a value below it is stored as {@link TOO_DEEP}. */
const MAX_PARAMS_DEPTH = 32
const TOO_DEEP = "<nested too deep>"

/**
 * A tool call's parameters as the JSON kept on record. A tool is handed scrape and check URLs, so
 * a string that is a URL with a token is cut to scheme, host and path. The depth is bounded:
 * the caller chooses the input, and it must leave an entry whatever its shape.
 */
const recordableParams = (value: unknown, depth: number): Schema.Json => {
	if (depth > MAX_PARAMS_DEPTH) return TOO_DEEP
	if (typeof value === "string") return redactWholeUrlSecrets(value)
	if (typeof value === "number" || typeof value === "boolean" || value === null) return value
	if (Arr.isArray(value)) return Arr.map(value, (item) => recordableParams(item, Num.increment(depth)))
	if (!Predicate.isObject(value)) return null
	return Rec.map(Rec.filter(value, Predicate.isNotUndefined), (item) =>
		recordableParams(item, Num.increment(depth)),
	)
}

/** Pathname only — strips any query string or fragment so query tokens never enter audit metadata. */
const requestPathname = (url: string): string => {
	if (URL.canParse(url)) return new URL(url).pathname
	const withoutQuery = Option.match(Str.indexOf("?")(url), {
		onNone: () => url,
		onSome: (queryStart) => Str.slice(0, queryStart)(url),
	})
	return Option.match(Str.indexOf("#")(withoutQuery), {
		onNone: () => withoutQuery,
		onSome: (hashStart) => Str.slice(0, hashStart)(withoutQuery),
	})
}

/** Redact URL secrets inside a POST read body before bounding its size. */
const redactRequestBody = (raw: string): string =>
	Option.match(decodeJsonOption(raw), {
		onSome: (parsed) => snapshot(recordableParams(parsed, 0)),
		onNone: () => snapshot(redactWholeUrlSecrets(raw)),
	})

const policyStatusOf = (ctor: Function): number | undefined => {
	if (!(PublicHttpErrorPolicyTypeId in ctor)) return undefined
	const definition = (
		ctor as {
			readonly [PublicHttpErrorPolicyTypeId]?: { readonly policy?: { readonly status?: number } }
		}
	)[PublicHttpErrorPolicyTypeId]
	return definition?.policy?.status
}

const annotatedStatusOf = (ctor: Function): number | undefined => {
	if (!("ast" in ctor)) return undefined
	const ast = (ctor as { readonly ast?: unknown }).ast
	if (typeof ast !== "object" || ast === null || !("annotations" in ast)) return undefined
	const annotations = (ast as { readonly annotations?: unknown }).annotations
	if (typeof annotations !== "object" || annotations === null || !("httpApiStatus" in annotations)) {
		return undefined
	}
	const status = (annotations as { readonly httpApiStatus?: unknown }).httpApiStatus
	return typeof status === "number" ? status : undefined
}

/** Error tags already audited as `outcome: "denied"` by `recordAccessDenial`. */
const DENIAL_AUDITED_ERROR_TAGS = new Set([
	"@maple/http/errors/LimitedRoleError",
	"@maple/http/errors/UnauthorizedError",
	"@maple/http/v2/InsufficientPermissionsError",
	"@maple/http/v2/InsufficientScopeError",
	"@maple/http/v2/InvalidCredentialsError",
])

const isDenialAuditedError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"_tag" in error &&
	typeof (error as { readonly _tag?: unknown })._tag === "string" &&
	DENIAL_AUDITED_ERROR_TAGS.has((error as { readonly _tag: string })._tag)

/** Resolve the HTTP status a typed failure maps to, or 0 when the failure carries none. */
const errorHttpStatus = (endpoint: HttpApiEndpoint.Top, error: unknown): number => {
	if (typeof error !== "object" || error === null) return 0
	const ctor = (error as { readonly constructor?: unknown }).constructor
	if (typeof ctor === "function") {
		const fromPolicy = policyStatusOf(ctor)
		if (fromPolicy !== undefined) return fromPolicy
		const fromClass = annotatedStatusOf(ctor)
		if (fromClass !== undefined) return fromClass
	}
	for (const schema of endpoint.error) {
		if (Schema.is(schema)(error)) return httpApiStatus(schema.ast) ?? 500
	}
	return 0
}

export interface AuditedReadSubject extends AuditAttribution {
	readonly orgId: OrgId
	readonly impersonation?: SessionImpersonation | undefined
}

/**
 * Wrap an authenticated endpoint response so that, when the endpoint is
 * annotated `AuditedRead`, the call is recorded once it completes — with the
 * HTTP status, the route, the request pathname, and (for POST searches) a
 * redacted, bounded snapshot of the body that says what was queried. A typed
 * failure still records an attempt with its HTTP status (or 0 when unknown);
 * an interrupt records nothing.
 */
export const withAuditedRead =
	(
		audit: AuditLogServiceApi,
		request: HttpServerRequest.HttpServerRequest,
		options: { readonly endpoint: HttpApiEndpoint.Top; readonly group: HttpApiGroup.Top },
		subject: AuditedReadSubject,
	) =>
	<E, R>(
		httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
	): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => {
		// A group-level `.annotate` lands on the group only (endpoint propagation
		// is `annotateEndpoints`), so both are consulted; the endpoint wins.
		const action =
			Context.get(options.endpoint.annotations, AuditedRead) ??
			Context.get(options.group.annotations, AuditedRead)
		if (action === undefined) return httpEffect
		const record = (status: number, outcome?: "allowed" | "denied") =>
			Effect.gen(function* () {
				// The handler already consumed (and cached) the body, so this is a
				// read of the same text, never a second parse of the stream.
				const body =
					request.method === "GET" || request.method === "HEAD"
						? undefined
						: yield* request.text.pipe(Effect.option)
				const tenantOption = yield* Effect.serviceOption(CurrentTenant.Context)
				const impersonation =
					subject.impersonation ??
					Option.getOrUndefined(
						Option.flatMap(tenantOption, (tenant) => Option.fromNullishOr(tenant.impersonation)),
					)
				const sanitizedBody =
					body !== undefined && body._tag === "Some" && body.value !== ""
						? redactRequestBody(body.value)
						: undefined
				yield* audit.record({
					orgId: subject.orgId,
					actor: subject.actor,
					source: subject.source,
					action,
					...Option.match(Option.fromUndefinedOr(outcome), {
						onNone: () => undefined,
						onSome: (outcome) => ({ outcome }),
					}),
					metadata: {
						endpoint: `${options.group.identifier}.${options.endpoint.identifier}`,
						method: request.method,
						path: requestPathname(request.url),
						status,
						...Option.match(Option.fromUndefinedOr(sanitizedBody), {
							onNone: () => undefined,
							onSome: (sanitizedBody) => ({ body: sanitizedBody }),
						}),
						...impersonationMetadata(impersonation),
					},
					...httpRequestForensics(request),
				})
			})
		return httpEffect.pipe(
			Effect.tap((response) => record(response.status)),
			// A rejected read (bad parameters, not found) is still an attempt;
			// record its HTTP status when the error carries one, else 0.
			// Errors already emitted by `recordAccessDenial` are suppressed to avoid
			// conflicting rows; other handler-level 401/403 failures are recorded as denied.
			Effect.tapError((error) => {
				if (isDenialAuditedError(error)) return Effect.void
				const status = errorHttpStatus(options.endpoint, error)
				return record(status, status === 401 || status === 403 ? "denied" : undefined)
			}),
		)
	}

export interface McpToolAuditInput {
	readonly tenant: TenantContext
	readonly name: string
	/** The tool's human title, so the audit log can read "Search Repository Checkout", not `sandbox_grep`. */
	readonly title?: string | undefined
	/** A tool family's action (`create`, `update`, ...); the name alone merges them. */
	readonly action?: string | undefined
	readonly input: unknown
	readonly surface: McpToolSurface
	readonly isError: boolean
}

/**
 * One `mcp_tool.called` entry per tool invocation, whichever surface drove it.
 * The surface is a label on the entry; who performed the call is the tenant and
 * the turn's origin, which is what {@link auditAttribution} reads.
 */
export const recordMcpToolAudit = (input: McpToolAuditInput) =>
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const info = yield* CurrentAuditActor
		const forensics = yield* currentRequestForensics
		yield* audit.record({
			orgId: input.tenant.orgId,
			...auditAttribution(input.tenant, info),
			action: "mcp_tool.called",
			metadata: {
				tool: input.name,
				...Option.match(Option.fromUndefinedOr(input.title), {
					onNone: () => undefined,
					onSome: (title) => ({ tool_title: title }),
				}),
				...Option.match(Option.fromUndefinedOr(input.action), {
					onNone: () => undefined,
					onSome: (action) => ({ tool_action: action }),
				}),
				surface: input.surface,
				// Which Maple agent ran it (investigation, code review, ...); absent for a public MCP call.
				...Option.match(Option.fromUndefinedOr(input.tenant.chatMode), {
					onNone: () => undefined,
					onSome: (chatMode) => ({ agent: chatMode }),
				}),
				is_error: input.isError,
				params: snapshot(recordableParams(input.input, 0)),
				...originMetadata(input.tenant.turnOrigin),
				...impersonationMetadata(input.tenant.impersonation),
			},
			...forensics,
		})
	})

export type RawSqlAuditResult =
	| { readonly _tag: "rows"; readonly rowCount: number }
	/** The safety pass refused the statement before it ran. */
	| { readonly _tag: "rejected"; readonly reason: string }
	/** The warehouse refused or failed the statement. */
	| { readonly _tag: "failed"; readonly error: string }

export interface RawSqlAuditInput {
	readonly tenant: AuditTenant
	readonly sql: string
	/** The executor context label: `mcp.run_sql`, `rawSql`, … */
	readonly context: string
	readonly startTime: string
	readonly endTime: string
	readonly result: RawSqlAuditResult
}

/**
 * One `telemetry.sql_executed` entry per raw SQL statement — the statement
 * itself, the window it ran over, and how it ended. A statement the safety
 * pass refused is a `denied` entry: an attempt to read outside the guardrails
 * is exactly what an auditor asks about.
 */
export const recordRawSqlAudit = (input: RawSqlAuditInput) =>
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const info = yield* CurrentAuditActor
		const forensics = yield* currentRequestForensics
		const { actor, source } = auditAttribution(input.tenant, info)
		yield* audit.record({
			orgId: input.tenant.orgId,
			actor,
			source,
			action: "telemetry.sql_executed",
			...(input.result._tag === "rejected"
				? { outcome: "denied", denialReason: input.result.reason }
				: undefined),
			metadata: {
				sql: snapshot(input.sql),
				context: input.context,
				start_time: input.startTime,
				end_time: input.endTime,
				...(input.result._tag === "rows" ? { row_count: input.result.rowCount } : undefined),
				...(input.result._tag === "failed" ? { error: input.result.error } : undefined),
				// A statement read on someone's behalf is the entry an auditor asks about
				// first, so it carries who asked rather than leaving that to its tool entry.
				...originMetadata(input.tenant.turnOrigin),
				...impersonationMetadata(input.tenant.impersonation),
			},
			...forensics,
		})
	})

export const describeFailure = (error: { readonly _tag: string; readonly message?: string }): string =>
	error.message ?? error._tag
