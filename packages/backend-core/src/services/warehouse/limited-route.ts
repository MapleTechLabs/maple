import { Effect, Option, Array as Arr } from "effect"
import { WarehouseDataScopeError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { ExecutionTenant, RoutePurpose, RouteScope } from "@maple/query-engine/execution"
import { orgScopedReadsApply } from "@maple/backend-platform/WarehouseConfig"
import {
	columnsNamed,
	locatorExposed,
	locatorMeasureColumns,
	rowFilterFor,
	SCOPED_DATASOURCES,
	type ScopedRead,
} from "./data-scope"
import { resolveManagedConfig } from "./managed-config"
import { resolveOverride, scopedReadToken, type RouteCredentials } from "./route-credentials"
import {
	datasourcesMentionedIn,
	describeWarehouseTable,
	listTrustedReadDatasourceNames,
	withoutStringLiterals,
} from "./warehouse-catalog"

const outsideScope = (label: string, message: string) =>
	new WarehouseDataScopeError({ pipeName: label, message })

// A locator's measure columns, from its definition, as one pattern. Built once per locator.
const measurePatterns = new Map<string, Option.Option<RegExp>>()
const measuresOf = (locator: string): Option.Option<RegExp> => {
	const known = measurePatterns.get(locator)
	if (known !== undefined) return known
	const pattern = Option.map(Option.fromNullishOr(describeWarehouseTable(locator)), (table) =>
		columnsNamed(
			locatorMeasureColumns(
				locator,
				Arr.map(table.columns, (column) => column.name),
			),
		),
	)
	measurePatterns.set(locator, pattern)
	return pattern
}

// A locator with no definition to take its measures from cannot be judged, so it is refused.
const exposesLocator = (bare: string, locator: string): boolean =>
	Option.match(measuresOf(locator), {
		onNone: () => true,
		onSome: (measures) => locatorExposed(bare, locator, measures),
	})

/**
 * The row filter of every datasource a read limited to `namespaces` may touch. A compiled
 * statement that names one it cannot keep to them, or answers with a locator's rows, fails
 * here, with a reason, rather than at the database; caller SQL gets a token that leaves those out.
 */
const limitedRowFilters = (
	everyDatasource: ReadonlyArray<string>,
	namespaces: ReadonlyArray<string>,
	label: string,
	statement: string | undefined,
): Effect.Effect<ReadonlyMap<string, string>, WarehouseDataScopeError> => {
	const read: ScopedRead = statement === undefined ? "caller-sql" : "compiled"
	// Caller SQL has no statement here: nothing is named, and the token decides what it reads.
	const bare = withoutStringLiterals(statement ?? "")
	const named = statement === undefined ? [] : datasourcesMentionedIn(bare, everyDatasource)
	const filterOf = (name: string) =>
		Option.map(rowFilterFor(name, namespaces, read), (filter) => [name, filter] as const)
	const unreadable = Arr.filter(named, (name) => Option.isNone(filterOf(name)))
	if (unreadable.length > 0) {
		return Effect.fail(
			outsideScope(
				label,
				`Your role is limited to some namespaces, and ${Arr.join(unreadable, ", ")} cannot be limited to them.`,
			),
		)
	}
	// A locator is read unfiltered, which is sound only while nothing it holds reaches the answer.
	const answering = Arr.filter(
		named,
		(name) => SCOPED_DATASOURCES.get(name) === "locator" && exposesLocator(bare, name),
	)
	if (answering.length > 0) {
		return Effect.fail(
			outsideScope(
				label,
				`Your role is limited to some namespaces, and this read answers from ${Arr.join(answering, ", ")}, which cannot be limited to them.`,
			),
		)
	}
	const wanted = named.length === 0 ? Arr.fromIterable(SCOPED_DATASOURCES.keys()) : named
	return Effect.succeed(new Map(Arr.getSomes(Arr.map(wanted, filterOf))))
}

/**
 * The route of a read limited to `namespaces`. Only managed Tinybird's token carries row
 * filters, so an org's own ClickHouse, a vanilla ClickHouse, a deployment without the
 * signing key and a read declared to span organizations are all refused.
 */
export const makeLimitedRoute = (credentials: RouteCredentials) => {
	const everyDatasource = listTrustedReadDatasourceNames()
	const { env } = credentials
	return Effect.fnUntraced(function* (
		tenant: ExecutionTenant,
		purpose: RoutePurpose,
		label: string,
		scope: RouteScope | undefined,
		namespaces: ReadonlyArray<string>,
	) {
		yield* Effect.annotateCurrentSpan({
			"maple.data_scope.limited": true,
			"maple.data_scope.namespaces": namespaces.length,
		})
		if (scope?.kind === "cross-org") {
			return yield* outsideScope(
				label,
				"Your role is limited to some namespaces and cannot read across organizations.",
			)
		}
		if (!orgScopedReadsApply(env)) {
			return yield* outsideScope(
				label,
				"Your role is limited to some namespaces, which this deployment's warehouse cannot enforce.",
			)
		}
		// An org's own ClickHouse overrides reads and caller SQL, and has no token to carry a row filter.
		if (purpose !== "ingest") {
			const override = yield* resolveOverride(credentials, tenant, label)
			if (Option.isSome(override)) {
				return yield* outsideScope(
					label,
					"Your role is limited to some namespaces, which this organization's own ClickHouse cannot enforce.",
				)
			}
		}
		const statement = scope?.kind === "tenant" ? scope.sql : undefined
		const rowFilters = yield* limitedRowFilters(everyDatasource, namespaces, label, statement)
		const jwt = yield* scopedReadToken(credentials, tenant, label, statement, rowFilters)
		yield* Effect.annotateCurrentSpan("clientSource", "managed")
		yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt_limited")
		// A partition of its own, so a limited read never shares a client with an unlimited one.
		const clientCacheKey = `limited:${purpose}:${tenant.orgId}:${Policy.dataScopeKey({ _tag: "Namespaces", namespaces })}`
		if (purpose === "ingest") {
			yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
			return {
				source: "org-jwt" as const,
				config: { kind: "tinybird" as const, host: env.TINYBIRD_HOST, token: jwt },
				clientCacheKey,
			}
		}
		const managed = yield* resolveManagedConfig(env)
		if (managed.config.kind === "tinybird") {
			return {
				source: "org-jwt" as const,
				config: { ...managed.config, token: jwt },
				clientCacheKey,
			}
		}
		if (managed.config.kind === "tinybird-gateway") {
			return {
				source: "org-jwt" as const,
				config: { ...managed.config, password: jwt },
				clientCacheKey,
			}
		}
		return yield* outsideScope(
			label,
			"Your role is limited to some namespaces, which this deployment's warehouse cannot enforce.",
		)
	})
}
