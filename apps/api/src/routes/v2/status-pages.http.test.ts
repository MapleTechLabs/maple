import { describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2, StatusPagePublicId, UptimeMonitorPublicId } from "@maple/domain/http/v2"
import { UptimeMonitorId, StatusPageId } from "@maple/primitives"
import { StatusPageKeys, statusPageAddress, utcDay } from "@maple/domain/status-page"
import { useFreshTestDb, executeSql } from "@maple/backend-testing/test-pglite"
import { StatusPagePublisher } from "@maple/backend-alerting/status-pages/StatusPagePublisher"
import { StatusPageStore } from "@maple/backend-alerting/status-pages/StatusPageStore"
import { cleanupRows } from "@maple/backend-alerting/status-pages/status-page-test-support"
import { StatusPagePublishDbError } from "@maple/backend-alerting/status-pages/publish-errors"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { LiveActivitiesService } from "@maple/backend-notifications/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend-notifications/push/MobileDevicesService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer } from "./v2-test-support"
import { HttpV2StatusPageIncidentsLive, HttpV2StatusPagesLive } from "./status-pages.http"
import { StatusPagesService } from "@maple/backend-alerting/status-pages/StatusPagesService"
import { StatusPageSnapshotBuilder } from "@maple/backend-alerting/status-pages/StatusPageSnapshotBuilder"
import { CloudflareCustomHostnames } from "@maple/backend-alerting/status-pages/CloudflareCustomHostnames"
import { StatusPageCustomDomainsService } from "@maple/backend-alerting/status-pages/StatusPageCustomDomainsService"
import { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"

/**
 * Custom domains over the Cloudflare test double, with no ownership record published in DNS;
 * `cnameTarget: null` is a deployment without them.
 */
const customDomainsLayer = (cnameTarget: string | null = "status-domains.maple.test") =>
	Layer.effect(StatusPageCustomDomainsService, StatusPageCustomDomainsService.make).pipe(
		Layer.provide(
			Layer.effect(
				CloudflareCustomHostnames,
				CloudflareCustomHostnames.makeInMemory({ cnameTarget }).pipe(
					Effect.map((double) => double.api),
				),
			),
		),
		Layer.provide(Layer.succeed(DnsTxtResolver, { lookupTxt: () => Effect.succeed([]) })),
	)

/** `/v2/status_pages` and `/v2/status_page_incidents` over an embedded PGlite with the real service. */

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_status_pages_e2e")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_status_pages_other")
const USER = Schema.decodeSync(UserId)("user_status_pages_e2e")
const MEMBER = { source: "maple_cli", roles: ["org:member"], deviceName: "laptop" }

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3488",
			MCP_PORT: "3489",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_API_BASE_URL: "https://api.maple.test",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

/** A publisher that records the pages it was asked to publish, or fails every publish. */
const fakePublisher = (published: Array<StatusPageId>, options: { readonly fail?: boolean } = {}) =>
	Layer.succeed(StatusPagePublisher, {
		publish: (pageId) =>
			options.fail === true
				? Effect.fail(new StatusPagePublishDbError({ message: "edge down" }))
				: Effect.sync(() => {
						published.push(pageId)
						return { pageId, revision: 1, written: true }
					}),
		sweep: () => Effect.die("unused"),
		heartbeat: () => Effect.void,
	})

const makeHarness = (
	publisher?: Layer.Layer<StatusPagePublisher>,
	customDomains: ReturnType<typeof customDomainsLayer> = customDomainsLayer(),
	store?: Layer.Layer<StatusPageStore>,
) => {
	const testDb = freshDb()
	const audit = makeMemoryAuditLog()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		MobileDevicesService.layer,
		LiveActivitiesService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.statusPages, MapleApiV2.groups.statusPageIncidents),
	).pipe(
		Layer.provide(
			Layer.mergeAll(HttpV2StatusPagesLive, HttpV2StatusPageIncidentsLive).pipe(
				Layer.provide(
					Layer.mergeAll(StatusPagesService.layer, StatusPageSnapshotBuilder.layer, customDomains),
				),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(Layer.succeed(AuditLogService, audit)),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
		Layer.provideMerge(publisher ?? Layer.empty),
		Layer.provideMerge(store ?? Layer.empty),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body !== undefined ? { "content-type": "application/json" } : undefined),
				},
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: JSON.stringify(body) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}

	const bootstrapKey = (orgId: OrgId = ORG, metadataJson?: Record<string, unknown>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(orgId, USER, { name: "status-pages-test", metadataJson })
			}),
		)

	const auditEntries = (action: string) =>
		Effect.runPromise(audit.list(ORG, { action, limit: 100, offset: 0 }))

	const sql = (text: string, params: ReadonlyArray<unknown>) => executeSql(testDb, text, [...params])

	return {
		request,
		bootstrapKey,
		auditEntries,
		cleanups: () => Effect.runPromise(cleanupRows(testDb)),
		sql,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

const withHarness = (
	body: (harness: ReturnType<typeof makeHarness>) => Promise<void>,
	publisher?: Layer.Layer<StatusPagePublisher>,
	customDomains?: ReturnType<typeof customDomainsLayer>,
	store?: Layer.Layer<StatusPageStore>,
) =>
	Effect.runPromise(
		Effect.acquireUseRelease(
			Effect.sync(() => makeHarness(publisher, customDomains, store)),
			(harness) => Effect.promise(() => body(harness)),
			(harness) => Effect.promise(() => harness.dispose()),
		),
	)

describe("v2 status pages", () => {
	it.each([false, true])(
		"removes only routes still owned by the deleted page (reassigned: %s)",
		async (reassigned) => {
			const memory = await Effect.runPromise(StatusPageStore.makeInMemory)
			await withHarness(
				async (harness) => {
					const { secret: token } = await harness.bootstrapKey()
					const created = await harness.request("POST", "/v2/status_pages", token, {
						name: "Acme",
						slug: "acme-edge",
					})
					const pageId = Schema.decodeSync(StatusPagePublicId)(created.body.id)
					const hostname = "status.acme.com"
					const domain = await harness.request(
						"PUT",
						`/v2/status_pages/${created.body.id}/custom_domain`,
						token,
						{ hostname },
					)
					expect(domain.status).toBe(200)
					const owner = reassigned ? StatusPageId.make(crypto.randomUUID()) : pageId
					const address = await Effect.runPromise(statusPageAddress(ORG, "acme-edge"))
					await Effect.runPromise(
						Effect.all([
							memory.api.putSnapshot(pageId, "{}"),
							memory.api.putRoutes(owner, { address, hostnames: [hostname] }),
							memory.api.putRoutes(owner, { address: "acme-edge", hostnames: [] }),
						]),
					)
					const removed = await harness.request(
						"DELETE",
						`/v2/status_pages/${created.body.id}`,
						token,
					)
					expect(removed.status).toBe(200)
					const { kv } = await Effect.runPromise(memory.contents)
					expect(kv.has(StatusPageKeys.snapshot(pageId))).toBe(false)
					const remaining = reassigned ? owner : undefined
					expect(kv.get(StatusPageKeys.slug(address))).toBe(remaining)
					expect(kv.get(StatusPageKeys.slug("acme-edge"))).toBe(remaining)
					expect(kv.get(StatusPageKeys.host(hostname))).toBe(remaining)
				},
				undefined,
				undefined,
				Layer.succeed(StatusPageStore, memory.api),
			)
		},
	)

	it("keeps the deletion audited and cleanup queued when the edge is unavailable", async () => {
		const memory = await Effect.runPromise(StatusPageStore.makeInMemory)
		await Effect.runPromise(memory.setFailing(true))
		await withHarness(
			async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const created = await harness.request("POST", "/v2/status_pages", token, {
					name: "Acme",
					slug: "acme-queued",
				})
				const id = created.body.id
				const removed = await harness.request("DELETE", `/v2/status_pages/${id}`, token)
				expect(removed.body).toEqual({ id, object: "status_page", deleted: true })
				expect(await harness.cleanups()).toEqual([
					{ page_id: Schema.decodeSync(StatusPagePublicId)(id), slug: "acme-queued" },
				])
				const [entry] = await harness.auditEntries("status_page.deleted")
				expect(entry?.metadata).toMatchObject({ name: "Acme", slug: "acme-queued" })
			},
			undefined,
			undefined,
			Layer.succeed(StatusPageStore, memory.api),
		)
	})

	it("creates, retrieves, updates and deletes a page", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const created = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme Status",
				slug: "acme-status",
				theme: { accent: "#1A2B3C" },
			})
			expect(created.status).toBe(200)
			expect(created.body).toMatchObject({
				object: "status_page",
				name: "Acme Status",
				slug: "acme-status",
				theme: {
					preset: "default",
					appearance: "auto",
					accent: "#1a2b3c",
					background: null,
					text: null,
					card: null,
					border: null,
					radius: "md",
					font: "sans",
				},
				auto_incidents: "off",
				revision: 1,
				published_revision: 0,
				published_at: null,
			})
			const id: string = created.body.id
			expect(id).toMatch(/^stp_/)

			const retrieved = await harness.request("GET", `/v2/status_pages/${id}`, token)
			expect(retrieved.body).toEqual(created.body)

			const updated = await harness.request("PATCH", `/v2/status_pages/${id}`, token, {
				description: "Live status of Acme.",
				auto_incidents: "draft",
				auto_incident_template: { title: "  {component} is unavailable ", delay_minutes: 5 },
				theme: { preset: "paper", appearance: "light", background: "#FFFDF7" },
			})
			expect(updated.status).toBe(200)
			expect(created.body.auto_incident_template).toEqual({
				title: null,
				message: null,
				impact: "major",
				delay_minutes: 0,
			})
			const patched = await harness.request("PATCH", `/v2/status_pages/${id}`, token, {
				auto_incident_template: { impact: "minor" },
			})
			// Omitted template fields keep their values.
			expect(patched.body.auto_incident_template).toEqual({
				title: "{component} is unavailable",
				message: null,
				impact: "minor",
				delay_minutes: 5,
			})
			// A config that says nothing about the template, as an older Terraform sends, keeps it.
			const config = await harness.request("GET", `/v2/status_pages/${id}/config`, token)
			const { auto_incident_template: _template, version: _version, ...without } = config.body
			const applied = await harness.request("PUT", `/v2/status_pages/${id}/config`, token, without)
			expect(applied.body.auto_incident_template).toEqual(patched.body.auto_incident_template)
			const tooLong = await harness.request("PATCH", `/v2/status_pages/${id}`, token, {
				auto_incident_template: { delay_minutes: 61 },
			})
			expect(tooLong.status).toBe(400)
			// Omitted theme fields keep their values.
			expect(updated.body.theme).toMatchObject({
				preset: "paper",
				appearance: "light",
				accent: "#1a2b3c",
				background: "#fffdf7",
			})

			const unreadable = await harness.request("PATCH", `/v2/status_pages/${id}`, token, {
				theme: { text: "#777777", background: "#ffffff" },
			})
			expect(unreadable.status).toBe(400)
			expect(unreadable.body.error.message).toContain("4.48:1")
			expect(updated.body).toMatchObject({
				name: "Acme Status",
				description: "Live status of Acme.",
				auto_incidents: "draft",
			})
			expect(updated.body.revision).toBeGreaterThan(created.body.revision)

			const listed = await harness.request("GET", "/v2/status_pages", token)
			expect(listed.body.data.map((page: { id: string }) => page.id)).toEqual([id])

			// No edge storage is bound in the harness, so the minutely sweep owns publishing.
			const published = await harness.request("POST", `/v2/status_pages/${id}/publish`, token)
			expect(published.body).toEqual({
				id,
				object: "status_page.publish_result",
				outcome: "queued",
				revision: patched.body.revision,
			})

			const removed = await harness.request("DELETE", `/v2/status_pages/${id}`, token)
			expect(removed.body).toEqual({ id, object: "status_page", deleted: true })
			const missing = await harness.request("GET", `/v2/status_pages/${id}`, token)
			expect(missing.status).toBe(404)
			expect(missing.body.error.code).toBe("status_page_not_found")
		}))

	it("sets, refuses and clears the footer links", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const created = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme Status",
				slug: "acme-links",
				privacy_url: "https://acme.example/privacy",
			})
			expect(created.status).toBe(200)
			expect(created.body).toMatchObject({
				privacy_url: "https://acme.example/privacy",
				terms_url: null,
			})
			const path = `/v2/status_pages/${created.body.id}`

			const insecure = await harness.request("PATCH", path, token, {
				terms_url: "http://acme.example/terms",
			})
			expect(insecure.status).toBe(400)
			expect(insecure.body.error.message).toContain("Terms of service URL")

			const updated = await harness.request("PATCH", path, token, {
				privacy_url: null,
				terms_url: "https://acme.example/terms",
			})
			expect(updated.body).toMatchObject({ privacy_url: null, terms_url: "https://acme.example/terms" })
			const config = await harness.request("GET", `${path}/config`, token)
			expect(config.body).toMatchObject({ privacy_url: null, terms_url: "https://acme.example/terms" })
		}))

	it("refuses a taken slug and an invalid one", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			await harness.request("POST", "/v2/status_pages", token, { name: "A", slug: "acme-status" })
			const taken = await harness.request("POST", "/v2/status_pages", token, {
				name: "B",
				slug: "acme-status",
			})
			expect(taken.status).toBe(409)
			expect(taken.body.error.code).toBe("status_page_slug_taken")
			const invalid = await harness.request("POST", "/v2/status_pages", token, {
				name: "C",
				slug: "Not A Slug",
			})
			expect(invalid.status).toBe(400)
			expect(invalid.body.error.code).toBe("status_page_invalid")
		}))

	it("issues a break-glass token once and revokes it", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const page = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme",
				slug: "acme-glass",
			})
			const issued = await harness.request(
				"POST",
				`/v2/status_pages/${page.body.id}/rotate_break_glass`,
				token,
			)
			expect(issued.body.token).toMatch(/^mstat_/)
			expect(issued.body.token_suffix).toBe(issued.body.token.slice(-6))
			const retrieved = await harness.request("GET", `/v2/status_pages/${page.body.id}`, token)
			expect(retrieved.body.break_glass_token_suffix).toBe(issued.body.token_suffix)
			expect(JSON.stringify(retrieved.body)).not.toContain(issued.body.token)

			const revoked = await harness.request(
				"DELETE",
				`/v2/status_pages/${page.body.id}/break_glass`,
				token,
			)
			expect(revoked.body.break_glass_token_suffix).toBeNull()
		}))

	it("leaves the password and visibility to engineers and admins, never returns the password, and shows members the page", () =>
		withHarness(async (harness) => {
			const { secret: admin } = await harness.bootstrapKey()
			const { secret: engineer } = await harness.bootstrapKey(ORG, {
				...MEMBER,
				roles: ["org:engineer"],
			})
			const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
			const page = await harness.request("POST", "/v2/status_pages", admin, {
				name: "Acme",
				slug: "acme-locked",
			})
			const path = `/v2/status_pages/${page.body.id}`
			const password = "correct horse battery"

			expect((await harness.request("PUT", `${path}/password`, member, { password })).status).toBe(403)
			expect((await harness.request("PATCH", path, member, { visibility: "internal" })).status).toBe(
				403,
			)
			expect((await harness.request("GET", path, member)).body.visibility).toBe("public")
			// Refused inside the handler, and recorded like a refusal at the gate.
			const denied = await harness.auditEntries("api.request")
			expect(
				Arr.map(denied, (entry) => [entry.outcome, entry.actorType, entry.source, entry.metadata]),
			).toEqual(
				expect.arrayContaining([
					[
						"denied",
						"api_key",
						"api",
						{ method: "PUT", path: `${path}/password`, permission: "status_pages:access" },
					],
					["denied", "api_key", "api", { method: "PATCH", path, permission: "status_pages:edit" }],
				]),
			)

			const short = await harness.request("PUT", `${path}/password`, engineer, { password: "short" })
			expect(short.status).toBe(400)
			const set = await harness.request("PUT", `${path}/password`, engineer, { password })
			expect(set.body.has_password).toBe(true)
			expect(JSON.stringify(set.body)).not.toContain(password)
			const locked = await harness.request("PATCH", path, engineer, { visibility: "password" })
			expect(locked.body.visibility).toBe("password")
			const removing = await harness.request("DELETE", `${path}/password`, engineer)
			expect(removing.status).toBe(400)

			const view = await harness.request("GET", `${path}/view`, member)
			expect(view.status).toBe(200)
			expect(view.body.page.visibility).toBe("password")
			expect(view.body).not.toHaveProperty("passwordHash")
			expect(view.body).not.toHaveProperty("breakGlassTokenSha256")
			expect(JSON.stringify(view.body)).not.toContain("pbkdf2")
		}))

	it("adds, reorders, updates and removes components", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const page = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme",
				slug: "acme-parts",
			})
			const base = `/v2/status_pages/${page.body.id}/components`
			const api = await harness.request("POST", base, token, { name: "API" })
			const web = await harness.request("POST", base, token, { name: "Dashboard", group: "Apps" })
			expect(api.body).toMatchObject({ object: "status_page_component", position: 0, group: null })
			expect(web.body).toMatchObject({ position: 1, group: "Apps" })

			const reordered = await harness.request("POST", `${base}/reorder`, token, {
				component_ids: [web.body.id, api.body.id],
			})
			expect(reordered.body.data.map((c: { name: string }) => c.name)).toEqual(["Dashboard", "API"])
			const partial = await harness.request("POST", `${base}/reorder`, token, {
				component_ids: [web.body.id],
			})
			expect(partial.status).toBe(400)

			const updated = await harness.request("PATCH", `${base}/${api.body.id}`, token, {
				manual_status: "degraded",
			})
			expect(updated.body).toMatchObject({ name: "API", manual_status: "degraded" })

			// A component addressed through another page is not found.
			const other = await harness.request("POST", "/v2/status_pages", token, {
				name: "Other",
				slug: "acme-other",
			})
			const crossPage = await harness.request(
				"PATCH",
				`/v2/status_pages/${other.body.id}/components/${api.body.id}`,
				token,
				{ name: "Hijack" },
			)
			expect(crossPage.status).toBe(404)
			expect(crossPage.body.error.code).toBe("status_page_component_not_found")

			const removed = await harness.request("DELETE", `${base}/${api.body.id}`, token)
			expect(removed.body).toEqual({ id: api.body.id, object: "status_page_component", deleted: true })
			const listed = await harness.request("GET", base, token)
			expect(listed.body.data.map((c: { id: string }) => c.id)).toEqual([web.body.id])
		}))

	it("runs an incident from draft to resolved", () =>
		withHarness(async (harness) => {
			const { secret: admin } = await harness.bootstrapKey()
			const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
			const page = await harness.request("POST", "/v2/status_pages", admin, {
				name: "Acme",
				slug: "acme-incidents",
			})
			const component = await harness.request(
				"POST",
				`/v2/status_pages/${page.body.id}/components`,
				admin,
				{
					name: "API",
				},
			)

			// Responders post incidents without being org admins.
			const opened = await harness.request("POST", "/v2/status_page_incidents", member, {
				page_id: page.body.id,
				title: "Elevated API errors",
				body: "We are looking into elevated error rates.",
				component_ids: [component.body.id],
				published: false,
			})
			expect(opened.status).toBe(200)
			expect(opened.body).toMatchObject({
				object: "status_page_incident",
				page_id: page.body.id,
				kind: "incident",
				impact: "minor",
				status: "investigating",
				published: false,
				resolved_at: null,
				component_ids: [component.body.id],
			})
			expect(opened.body.updates).toHaveLength(1)
			expect(opened.body.updates[0]).toMatchObject({ source: "api", status: "investigating" })
			const id: string = opened.body.id

			const published = await harness.request("PATCH", `/v2/status_page_incidents/${id}`, member, {
				published: true,
				impact: "major",
			})
			expect(published.body).toMatchObject({ published: true, impact: "major" })

			const resolved = await harness.request(
				"POST",
				`/v2/status_page_incidents/${id}/updates`,
				member,
				{
					status: "resolved",
					body: "Error rates are back to normal.",
				},
			)
			expect(resolved.body.status).toBe("resolved")
			expect(resolved.body.resolved_at).not.toBeNull()
			expect(resolved.body.updates.map((u: { status: string }) => u.status)).toEqual([
				"resolved",
				"investigating",
			])

			const open = await harness.request(
				"GET",
				`/v2/status_page_incidents?page_id=${page.body.id}`,
				member,
			)
			expect(open.body.data).toEqual([])
			const closed = await harness.request("GET", "/v2/status_page_incidents?state=closed", member)
			expect(closed.body.data.map((i: { id: string }) => i.id)).toEqual([id])

			const wrongStatus = await harness.request(
				"POST",
				`/v2/status_page_incidents/${id}/updates`,
				member,
				{
					status: "completed",
					body: "Maintenance status on an incident.",
				},
			)
			expect(wrongStatus.status).toBe(400)

			const removed = await harness.request("DELETE", `/v2/status_page_incidents/${id}`, member)
			expect(removed.body).toEqual({ id, object: "status_page_incident", deleted: true })
		}))

	it("schedules maintenance with its window", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const page = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme",
				slug: "acme-maint",
			})
			const scheduled = await harness.request("POST", "/v2/status_page_incidents", token, {
				page_id: page.body.id,
				kind: "maintenance",
				title: "Database upgrade",
				body: "We are upgrading the primary database.",
				scheduled_start: "2099-08-01T02:00:00.000Z",
				scheduled_end: "2099-08-01T03:00:00.000Z",
			})
			expect(scheduled.body).toMatchObject({
				kind: "maintenance",
				status: "scheduled",
				impact: "none",
				scheduled_start: "2099-08-01T02:00:00.000Z",
				scheduled_end: "2099-08-01T03:00:00.000Z",
				started_at: "2099-08-01T02:00:00.000Z",
			})
			const noWindow = await harness.request("POST", "/v2/status_page_incidents", token, {
				page_id: page.body.id,
				kind: "maintenance",
				title: "Upgrade",
				body: "Soon.",
			})
			expect(noWindow.status).toBe(400)
		}))

	it("backdates an incident, records when it ended and caps an update at 20,000 characters", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const page = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme",
				slug: "acme-times",
			})
			const minute = 60_000
			const startedAt = DateTime.formatIso(
				DateTime.makeUnsafe(
					Math.floor(DateTime.nowUnsafe().epochMilliseconds / minute) * minute - 50 * minute,
				),
			)
			const endedAt = DateTime.formatIso(
				DateTime.makeUnsafe(
					Math.floor(DateTime.nowUnsafe().epochMilliseconds / minute) * minute - 5 * minute,
				),
			)
			const opened = await harness.request("POST", "/v2/status_page_incidents", token, {
				page_id: page.body.id,
				title: "Elevated API errors",
				body: "We are looking into elevated error rates.",
				started_at: startedAt,
			})
			expect(opened.body.started_at).toBe(startedAt)

			const tooLong = await harness.request(
				"POST",
				`/v2/status_page_incidents/${opened.body.id}/updates`,
				token,
				{ status: "identified", body: Str.repeat(20_001)("x") },
			)
			expect(tooLong.status).toBe(400)
			const resolved = await harness.request(
				"POST",
				`/v2/status_page_incidents/${opened.body.id}/updates`,
				token,
				{ status: "resolved", body: Str.repeat(20_000)("x"), resolved_at: endedAt },
			)
			expect(resolved.body).toMatchObject({ status: "resolved", resolved_at: endedAt })

			const beforeStart = await harness.request(
				"PATCH",
				`/v2/status_page_incidents/${opened.body.id}`,
				token,
				{ resolved_at: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(startedAt) - minute)) },
			)
			expect(beforeStart.status).toBe(400)
		}))

	it("refuses page and component writes from members", () =>
		withHarness(async (harness) => {
			const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
			const create = await harness.request("POST", "/v2/status_pages", member, {
				name: "Acme",
				slug: "acme-member",
			})
			expect(create.status).toBe(403)
			expect((await harness.request("GET", "/v2/status_pages", member)).status).toBe(200)
		}))

	it("hides one org's pages and incidents from another", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const { secret: outsider } = await harness.bootstrapKey(OTHER_ORG)
			const page = await harness.request("POST", "/v2/status_pages", token, {
				name: "Acme",
				slug: "acme-private",
			})
			const incident = await harness.request("POST", "/v2/status_page_incidents", token, {
				page_id: page.body.id,
				title: "Outage",
				body: "Investigating.",
			})

			const pagePath = `/v2/status_pages/${page.body.id}`
			const incidentPath = `/v2/status_page_incidents/${incident.body.id}`
			const reads = await Promise.all([
				harness.request("GET", pagePath, outsider),
				harness.request("PATCH", pagePath, outsider, { name: "Mine" }),
				harness.request("DELETE", pagePath, outsider),
				harness.request("GET", `${pagePath}/components`, outsider),
				harness.request("GET", incidentPath, outsider),
				harness.request("POST", `${incidentPath}/updates`, outsider, {
					status: "resolved",
					body: "Not yours.",
				}),
				harness.request("POST", "/v2/status_page_incidents", outsider, {
					page_id: page.body.id,
					title: "Fake",
					body: "Fake.",
				}),
			])
			expect(Arr.map(reads, (r) => r.status)).toEqual([404, 404, 404, 404, 404, 404, 404])
			expect((await harness.request("GET", "/v2/status_pages", outsider)).body.data).toEqual([])
			expect((await harness.request("GET", "/v2/status_page_incidents", outsider)).body.data).toEqual(
				[],
			)

			const intact = await harness.request("GET", incidentPath, token)
			expect(intact.body.status).toBe("investigating")
		}))

	describe("config", () => {
		const seedPage = async (harness: ReturnType<typeof makeHarness>, token: string, slug: string) => {
			const page = await harness.request("POST", "/v2/status_pages", token, { name: "Acme", slug })
			const base = `/v2/status_pages/${page.body.id}/components`
			const api = await harness.request("POST", base, token, { name: "API" })
			const web = await harness.request("POST", base, token, { name: "Web", group: "Apps" })
			return { id: page.body.id as string, apiId: api.body.id as string, webId: web.body.id as string }
		}

		it("round-trips the document without a revision bump", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id, apiId, webId } = await seedPage(harness, token, "acme-config")
				const read = await harness.request("GET", `/v2/status_pages/${id}/config`, token)
				expect(read.status).toBe(200)
				expect(read.body).toMatchObject({
					name: "Acme",
					slug: "acme-config",
					show_powered_by: true,
					auto_incidents: "off",
					components: [
						{ id: apiId, name: "API", group: null, monitor_id: null, show_uptime: true },
						{ id: webId, name: "Web", group: "Apps" },
					],
				})
				const before = (await harness.request("GET", `/v2/status_pages/${id}`, token)).body.revision
				expect(read.body.version).toMatch(/^[0-9a-z]+$/u)

				const applied = await harness.request(
					"PUT",
					`/v2/status_pages/${id}/config`,
					token,
					read.body,
				)
				expect(applied.status).toBe(200)
				expect(applied.body).toEqual(read.body)
				const after = (await harness.request("GET", `/v2/status_pages/${id}`, token)).body.revision
				// Nothing changed, so nothing republishes and nothing is audited.
				expect(after).toBe(before)
				expect(await harness.auditEntries("status_page.config_applied")).toEqual([])
			}))

		it("applies created, updated, deleted and reordered components with the page fields", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id, apiId, webId } = await seedPage(harness, token, "acme-apply")
				const applied = await harness.request("PUT", `/v2/status_pages/${id}/config`, token, {
					name: "Acme Inc",
					slug: "acme-apply",
					description: "Live status.",
					theme: { preset: "midnight" },
					components: [
						{ name: "Docs" },
						{ id: apiId, name: "Public API", manual_status: "degraded" },
					],
				})
				expect(applied.status).toBe(200)
				expect(applied.body).toMatchObject({
					name: "Acme Inc",
					description: "Live status.",
					theme: { preset: "midnight", appearance: "auto", accent: null },
					components: [
						{ name: "Docs", manual_status: null },
						{ id: apiId, name: "Public API", manual_status: "degraded" },
					],
				})
				expect(applied.body.components[0].id).toMatch(/^stc_/)
				const listed = await harness.request("GET", `/v2/status_pages/${id}/components`, token)
				expect(
					listed.body.data.map((c: { id: string; position: number }) => [c.id, c.position]),
				).toEqual([
					[applied.body.components[0].id, 0],
					[apiId, 1],
				])
				expect(listed.body.data.some((c: { id: string }) => c.id === webId)).toBe(false)
				const [entry, ...rest] = await harness.auditEntries("status_page.config_applied")
				expect(rest).toEqual([])
				expect(entry?.resourceId).toBe(id)
				expect(entry?.metadata).toMatchObject({
					name: "Acme Inc",
					components_created: 1,
					components_updated: 1,
					components_deleted: 1,
				})
			}))

		it("refuses an invalid document with a 400 naming the problem and changes nothing", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id } = await seedPage(harness, token, "acme-invalid")
				const other = await seedPage(harness, token, "acme-invalid-other")
				const path = `/v2/status_pages/${id}/config`
				const read = await harness.request("GET", path, token)
				const foreign = await harness.request("PUT", path, token, {
					...read.body,
					name: "Changed",
					components: [...read.body.components, { id: other.apiId, name: "Stolen" }],
				})
				expect(foreign.status).toBe(400)
				expect(foreign.body.error.code).toBe("status_page_invalid")
				expect(foreign.body.error.message).toContain(other.apiId)
				const duplicate = await harness.request("PUT", path, token, {
					...read.body,
					components: [...read.body.components, read.body.components[0]],
				})
				expect(duplicate.status).toBe(400)
				expect(duplicate.body.error.message).toContain("more than once")
				const malformed = await harness.request("PUT", path, token, { name: "No slug" })
				expect(malformed.status).toBe(400)
				expect((await harness.request("GET", path, token)).body).toEqual(read.body)
			}))

		it("refuses a key the document does not define, naming it, and changes nothing", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id } = await seedPage(harness, token, "acme-typo")
				const path = `/v2/status_pages/${id}/config`
				const read = await harness.request("GET", path, token)
				const [first, ...rest] = read.body.components
				const { show_uptime: _shown, ...withoutUptime } = first
				const typo = await harness.request("PUT", path, token, {
					...read.body,
					name: "Changed",
					components: [{ ...withoutUptime, show_uptim: false }, ...rest],
				})
				expect(typo.status).toBe(400)
				expect(typo.body.error.param).toBe("components[0].show_uptim")
				const topLevel = await harness.request("PUT", path, token, { ...read.body, colour: "red" })
				expect(topLevel.status).toBe(400)
				expect(topLevel.body.error.param).toBe("colour")
				expect((await harness.request("GET", path, token)).body).toEqual(read.body)
			}))

		it("with a stale if_version answers 409 and writes nothing; a current one applies", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id } = await seedPage(harness, token, "acme-stale")
				const path = `/v2/status_pages/${id}/config`
				const read = await harness.request("GET", path, token)
				await harness.request("POST", `/v2/status_pages/${id}/components`, token, { name: "Added" })
				const moved = await harness.request("GET", path, token)
				const stale = await harness.request("PUT", `${path}?if_version=${read.body.version}`, token, {
					...read.body,
					name: "Stale",
				})
				expect(stale.status).toBe(409)
				expect(stale.body.error.code).toBe("status_page_conflict")
				expect(stale.body.error.message).toContain("changed since it was read")
				expect((await harness.request("GET", path, token)).body).toEqual(moved.body)

				const current = await harness.request(
					"PUT",
					`${path}?if_version=${moved.body.version}`,
					token,
					{ ...moved.body, name: "Fresh" },
				)
				expect(current.status).toBe(200)
				expect(current.body.name).toBe("Fresh")
				expect(current.body.components.map((c: { name: string }) => c.name)).toContain("Added")
			}))

		it("refuses more than 200 components", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { id } = await seedPage(harness, token, "acme-big")
				const path = `/v2/status_pages/${id}/config`
				const read = await harness.request("GET", path, token)
				const tooMany = await harness.request("PUT", path, token, {
					...read.body,
					components: Array.from({ length: 201 }, (_, index) => ({ name: `C${index}` })),
				})
				expect(tooMany.status).toBe(400)
				expect((await harness.request("GET", path, token)).body).toEqual(read.body)
			}))

		it("hides another org's config and refuses members", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { secret: outsider } = await harness.bootstrapKey(OTHER_ORG)
				const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
				const { id } = await seedPage(harness, token, "acme-guarded")
				const path = `/v2/status_pages/${id}/config`
				const read = await harness.request("GET", path, token)
				expect((await harness.request("GET", path, outsider)).status).toBe(404)
				expect((await harness.request("PUT", path, outsider, read.body)).status).toBe(404)
				expect((await harness.request("GET", path, member)).status).toBe(200)
				const refused = await harness.request("PUT", path, member, { ...read.body, name: "Member" })
				expect(refused.status).toBe(403)
				expect((await harness.request("GET", path, token)).body.name).toBe("Acme")
			}))
	})

	describe("builder", () => {
		const NOW_DAY = utcDay(DateTime.nowUnsafe().epochMilliseconds)
		const encodeMonitor = Schema.encodeSync(UptimeMonitorPublicId)

		/** A monitor of `orgId` with its state and one day of checks; returns its `upm_` id. */
		const seedMonitor = async (
			harness: ReturnType<typeof makeHarness>,
			orgId: OrgId,
			status: "up" | "down",
		) => {
			const id = crypto.randomUUID()
			await harness.sql(
				`INSERT INTO uptime_monitors (id, org_id, name, kind, config_json, created_by, created_at, updated_at)
				 VALUES ($1, $2, 'API', 'heartbeat', '{"type":"heartbeat","graceSeconds":60}', $3, now(), now())`,
				[id, orgId, USER],
			)
			await harness.sql(
				`INSERT INTO uptime_monitor_states (monitor_id, org_id, status, recent_json, updated_at)
				 VALUES ($1, $2, $3, '[]', now())`,
				[id, orgId, status],
			)
			await harness.sql(
				`INSERT INTO uptime_monitor_daily (monitor_id, day, org_id, checks, failures, down_checks, last_check_at)
				 VALUES ($1, $2, $3, 12, 3, 3, now())`,
				[id, NOW_DAY, orgId],
			)
			return encodeMonitor(UptimeMonitorId.make(id))
		}

		it("creates a page with its components, published at once or as a draft", async () => {
			const published: Array<StatusPageId> = []
			await withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const monitor = await seedMonitor(harness, ORG, "up")
				const live = await harness.request("POST", "/v2/status_pages", token, {
					name: "Acme",
					slug: "acme-built",
					components: [
						{ name: "API", monitor_id: monitor },
						{ name: "Docs", group: "Web" },
					],
					publish: true,
				})
				expect(live.status).toBe(200)
				expect(live.body.draft).toBe(false)
				const components = await harness.request(
					"GET",
					`/v2/status_pages/${live.body.id}/components`,
					token,
				)
				expect(
					components.body.data.map((c: { name: string; monitor_id: string | null }) => [
						c.name,
						c.monitor_id,
					]),
				).toEqual([
					["API", monitor],
					["Docs", null],
				])
				expect(published).toHaveLength(1)

				const draft = await harness.request("POST", "/v2/status_pages", token, {
					name: "Acme draft",
					slug: "acme-built-draft",
					publish: false,
				})
				expect(draft.body.draft).toBe(true)
				expect(published).toHaveLength(1)
				// Publishing from the builder is audited as a publish; saving a draft is not.
				const builderPublishes = await harness.auditEntries("status_page.published")
				expect(builderPublishes).toHaveLength(1)
				expect(builderPublishes[0]?.metadata?.outcome).toBe("published")
				const publish = await harness.request(
					"POST",
					`/v2/status_pages/${draft.body.id}/publish`,
					token,
				)
				expect(publish.body.outcome).toBe("published")
				expect(published).toHaveLength(2)
				expect(await harness.auditEntries("status_page.published")).toHaveLength(2)
				expect(
					(await harness.request("GET", `/v2/status_pages/${draft.body.id}`, token)).body.draft,
				).toBe(false)
			}, fakePublisher(published))
		})

		it("keeps a created page when the publish after it fails", () =>
			withHarness(
				async (harness) => {
					const { secret: token } = await harness.bootstrapKey()
					const created = await harness.request("POST", "/v2/status_pages", token, {
						name: "Acme",
						slug: "acme-publish-fails",
						components: [{ name: "API" }],
						publish: true,
					})
					expect(created.status).toBe(200)
					expect(created.body).toMatchObject({ draft: false, published_revision: 0 })
					const [entry] = await harness.auditEntries("status_page.published")
					expect(entry?.metadata?.outcome).toBe("queued")
					expect(
						(await harness.request("GET", `/v2/status_pages/${created.body.id}`, token)).status,
					).toBe(200)
				},
				fakePublisher([], { fail: true }),
			))

		it("creates nothing when a component names another org's monitor", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const foreign = await seedMonitor(harness, OTHER_ORG, "up")
				const refused = await harness.request("POST", "/v2/status_pages", token, {
					name: "Acme",
					slug: "acme-foreign",
					components: [{ name: "API", monitor_id: foreign }],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain(foreign)
				expect((await harness.request("GET", "/v2/status_pages", token)).body.data).toEqual([])
			}))

		it("previews a draft for a member from real uptime history, writing nothing", () =>
			withHarness(async (harness) => {
				const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
				const monitor = await seedMonitor(harness, ORG, "down")
				const preview = await harness.request("POST", "/v2/status_pages/preview", member, {
					name: "",
					slug: "Half typed",
					components: [{ name: "Docs" }, { name: "API", monitor_id: monitor }],
				})
				expect(preview.status).toBe(200)
				expect(preview.body.page).toMatchObject({ name: "Status page", slug: "preview" })
				expect(preview.body.revision).toBe(0)
				const [docs, api] = preview.body.components
				expect([docs.name, docs.status, docs.days]).toEqual(["Docs", "operational", []])
				expect([api.name, api.status]).toEqual(["API", "major_outage"])
				expect(api.days.at(-1)).toEqual({ day: NOW_DAY, checks: 12, failures: 3, downChecks: 3 })
				expect((await harness.request("GET", "/v2/status_pages", member)).body.data).toEqual([])
			}))

		it("refuses to preview another org's monitor", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const foreign = await seedMonitor(harness, OTHER_ORG, "down")
				const refused = await harness.request("POST", "/v2/status_pages/preview", token, {
					name: "Acme",
					slug: "acme",
					components: [{ name: "API", monitor_id: foreign }],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.code).toBe("status_page_invalid")
			}))
	})
	describe("custom domains", () => {
		it("sets, reads, checks and removes a page's custom domain, audited", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const created = await harness.request("POST", "/v2/status_pages", token, {
					name: "Acme",
					slug: "acme-domain",
				})
				const id: string = created.body.id
				const none = await harness.request("GET", `/v2/status_pages/${id}/custom_domain`, token)
				expect(none.body).toMatchObject({
					object: "status_page_custom_domain",
					page_id: id,
					available: true,
					cname_target: "status-domains.maple.test",
					hostname: null,
					status: null,
					dns_records: [],
				})

				const set = await harness.request("PUT", `/v2/status_pages/${id}/custom_domain`, token, {
					hostname: " Status.Acme.com ",
				})
				expect(set.status).toBe(200)
				expect(set.body).toMatchObject({ hostname: "status.acme.com", status: "pending_dns" })
				expect(set.body.dns_records[0]).toEqual({
					type: "CNAME",
					name: "status.acme.com",
					value: "status-domains.maple.test",
					purpose: "routing",
				})
				expect(set.body.dns_records[1]).toMatchObject({
					type: "TXT",
					name: "_maple-challenge.status.acme.com",
					purpose: "ownership",
				})
				expect(set.body.dns_records[1].value).toMatch(/^maple-status-page=[0-9a-f]{32}$/)
				const read = await harness.request("GET", `/v2/status_pages/${id}/custom_domain`, token)
				expect(read.body).toEqual(set.body)

				const checked = await harness.request(
					"POST",
					`/v2/status_pages/${id}/custom_domain/check`,
					token,
				)
				expect(checked.status).toBe(200)
				expect(checked.body.hostname).toBe("status.acme.com")

				const removed = await harness.request("DELETE", `/v2/status_pages/${id}/custom_domain`, token)
				expect(removed.body).toMatchObject({ hostname: null, status: null })
				const again = await harness.request("DELETE", `/v2/status_pages/${id}/custom_domain`, token)
				expect(again.status).toBe(404)
				expect(again.body.error.code).toBe("status_page_custom_domain_not_found")

				const [setEntry] = await harness.auditEntries("status_page.custom_domain_set")
				expect(setEntry?.metadata).toMatchObject({
					hostname: "status.acme.com",
					previous_hostname: null,
				})
				const [removedEntry] = await harness.auditEntries("status_page.custom_domain_removed")
				expect(removedEntry?.metadata).toMatchObject({ hostname: "status.acme.com" })
			}))

		it("answers 400 for a hostname that cannot be a custom domain, 409 for a taken one", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const first = await harness.request("POST", "/v2/status_pages", token, {
					name: "A",
					slug: "acme-a",
				})
				const second = await harness.request("POST", "/v2/status_pages", token, {
					name: "B",
					slug: "acme-b",
				})
				for (const hostname of [
					"acme.com",
					"status.maple.dev",
					"10.1.2.3",
					"https://status.acme.com",
				]) {
					const refused = await harness.request(
						"PUT",
						`/v2/status_pages/${first.body.id}/custom_domain`,
						token,
						{ hostname },
					)
					expect(refused.status, hostname).toBe(400)
					expect(refused.body.error.type).toBe("invalid_request_error")
				}
				await harness.request("PUT", `/v2/status_pages/${first.body.id}/custom_domain`, token, {
					hostname: "status.acme.com",
				})
				const taken = await harness.request(
					"PUT",
					`/v2/status_pages/${second.body.id}/custom_domain`,
					token,
					{
						hostname: "status.acme.com",
					},
				)
				expect(taken.status).toBe(409)
				expect(taken.body.error.code).toBe("status_page_custom_domain_taken")
				// The first page never proved the hostname, so the answer names the record that claims it.
				expect(taken.body.error.message).toContain("_maple-challenge.status.acme.com")
			}))

		it("lets members read the domain but not change it", () =>
			withHarness(async (harness) => {
				const { secret: token } = await harness.bootstrapKey()
				const { secret: member } = await harness.bootstrapKey(ORG, MEMBER)
				const created = await harness.request("POST", "/v2/status_pages", token, {
					name: "A",
					slug: "acme-m",
				})
				const read = await harness.request(
					"GET",
					`/v2/status_pages/${created.body.id}/custom_domain`,
					member,
				)
				expect(read.status).toBe(200)
				const refused = await harness.request(
					"PUT",
					`/v2/status_pages/${created.body.id}/custom_domain`,
					member,
					{ hostname: "status.acme.com" },
				)
				expect(refused.status).toBe(403)
			}))

		it("says custom domains are unavailable on a deployment without them", () =>
			withHarness(
				async (harness) => {
					const { secret: token } = await harness.bootstrapKey()
					const created = await harness.request("POST", "/v2/status_pages", token, {
						name: "A",
						slug: "acme-u",
					})
					const read = await harness.request(
						"GET",
						`/v2/status_pages/${created.body.id}/custom_domain`,
						token,
					)
					expect(read.body).toMatchObject({ available: false, cname_target: null })
					const refused = await harness.request(
						"PUT",
						`/v2/status_pages/${created.body.id}/custom_domain`,
						token,
						{ hostname: "status.acme.com" },
					)
					expect(refused.status).toBe(503)
					expect(refused.body.error.code).toBe("status_page_custom_domains_unavailable")
				},
				undefined,
				customDomainsLayer(null),
			))
	})
})
