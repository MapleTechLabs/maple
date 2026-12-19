import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { DateTime, Schema, Array as Arr } from "effect"
import { RoleName } from "@maple/domain/http"
import {
	CreateStatusPageOutput,
	GetStatusPageOutput,
	PublishStatusPageOutput,
	SetStatusPageDomainOutput,
	StatusPageIncidentMutationOutput,
} from "@maple/domain/mcp-outputs"
import { executeSql } from "@maple/backend/testing/test-pglite"
import type { McpToolResult } from "../types"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// Custom domains look their ownership TXT record up over DNS over HTTPS: here no name has one.
// Installed before any request, as the HTTP client keeps the `fetch` it first sees.
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) =>
	String(input instanceof Request ? input.url : input).startsWith("https://cloudflare-dns.com/")
		? Promise.resolve(Response.json({ Status: 3 }))
		: realFetch(input, init)

let rt: EvalRuntime
beforeAll(async () => {
	rt = makeEvalRuntime()
	const now = DateTime.nowUnsafe().epochMilliseconds
	await executeSql(
		rt.testDb,
		`INSERT INTO status_pages (id, org_id, name, slug, created_by, created_at, updated_at)
		 VALUES ($1, $2, 'Acme Status', 'acme-status', $3, to_timestamp($4 / 1000.0), to_timestamp($4 / 1000.0))`,
		["7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1d01", rt.tenant.orgId, rt.tenant.userId, now],
	)
	await executeSql(
		rt.testDb,
		`INSERT INTO status_page_components (id, org_id, page_id, name, position, created_at, updated_at)
		 VALUES ($1, $2, $3, 'API', 0, to_timestamp($4 / 1000.0), to_timestamp($4 / 1000.0))`,
		[
			"7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1d02",
			rt.tenant.orgId,
			"7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1d01",
			now,
		],
	)
})
afterAll(async () => {
	await rt.dispose()
})

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, result: McpToolResult) =>
	Schema.decodeSync(schema)(result.structuredContent)

/** The page detail of a get_status_page call that named a page. */
const pageOf = (result: McpToolResult) => {
	const { page } = decode(GetStatusPageOutput, result)
	if (page === undefined) throw new Error(`no page in ${markdown(result)}`)
	return page
}

/** get_status_page with include_config, as its structured (wire) content. */
const readConfig = (runtime: EvalRuntime, page: string) =>
	runToolDirect(runtime, "get_status_page", { page, include_config: true })

describe("status page tools", () => {
	it("lists the org's pages with their REST ids", async () => {
		{
			const output = decode(GetStatusPageOutput, await runToolDirect(rt, "get_status_page", {}))
			expect(output.page).toBeUndefined()
			expect(output.pages).toHaveLength(1)
			expect(output.pages?.[0]).toMatchObject({ name: "Acme Status", slug: "acme-status" })
			expect(output.pages?.[0]?.id).toMatch(/^stp_/)
		}
		{
			// opens an agent incident as a draft that the page does not show
			const created = decode(
				StatusPageIncidentMutationOutput,
				await runToolDirect(rt, "post_status_page_update", {
					page: "acme-status",
					title: "Elevated API errors",
					message: "We are looking into elevated error rates.",
					components: ["API"],
					impact: "major",
				}),
			)
			expect(created.incident).toMatchObject({
				kind: "incident",
				status: "investigating",
				published: false,
				impact: "major",
			})
			expect(created.incident.id).toMatch(/^sti_/)

			// A draft names the component but does not change what visitors see.
			const page = pageOf(await runToolDirect(rt, "get_status_page", { page: "acme-status" }))
			expect(page.components).toMatchObject([{ name: "API", status: "operational" }])
			expect(Arr.map(page.activeIncidents, (i) => i.id)).toContain(created.incident.id)
			expect(page.freshness.publishPending).toBe(true)

			// Publishing with the next update puts it on the page.
			const updated = decode(
				StatusPageIncidentMutationOutput,
				await runToolDirect(rt, "post_status_page_update", {
					incident: created.incident.id,
					status: "identified",
					message: "We found the cause and are rolling back.",
					publish: true,
				}),
			)
			expect(updated.incident).toMatchObject({ status: "identified", published: true, updateCount: 2 })
			const liveResult = await runToolDirect(rt, "get_status_page", { page: "Acme Status" })
			// The follow-up needs public wording, so it is a notice, not a half-filled call.
			expect(markdown(liveResult)).toContain(
				"To update an open incident, call manage_status_page action=post_update",
			)
			const live = pageOf(liveResult)
			expect(live.components).toMatchObject([{ name: "API", status: "partial_outage" }])
			expect(live.overallStatus).toBe("partial_outage")

			const resolved = decode(
				StatusPageIncidentMutationOutput,
				await runToolDirect(rt, "post_status_page_update", {
					incident: created.incident.id,
					status: "resolved",
					message: "Error rates are back to normal.",
				}),
			)
			expect(resolved.action).toBe("resolved")
			expect(resolved.incident.status).toBe("resolved")
			expect(resolved.incident.resolvedAt).not.toBeNull()
		}
		{
			// warns that a published incident stays private while its page is a draft
			await executeSql(
				rt.testDb,
				`INSERT INTO status_pages (id, org_id, name, slug, draft, created_by, created_at, updated_at)
			 VALUES ($1, $2, 'Draft Status', 'draft-status', true, $3, now(), now())`,
				["7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1d0a", rt.tenant.orgId, rt.tenant.userId],
			)
			const result = await runToolDirect(rt, "post_status_page_update", {
				page: "draft-status",
				title: "Login delays",
				message: "Some sign-ins are slow.",
				publish: true,
			})
			const created = decode(StatusPageIncidentMutationOutput, result)
			expect(created.incident.published).toBe(true)
			expect(created.pageDraft).toBe(true)
			expect(markdown(result)).toContain("The page is a draft")
		}
		{
			// schedules maintenance as a draft with its window
			const result = await runToolDirect(rt, "post_status_page_update", {
				page: "acme-status",
				title: "Database upgrade",
				message: "The API may be read-only for a few minutes.",
				starts_at: "2099-08-01 02:00:00",
				ends_at: "2099-08-01T03:00:00Z",
				components: ["API"],
			})
			const output = decode(StatusPageIncidentMutationOutput, result)
			expect(output.action).toBe("scheduled")
			expect(output.incident).toMatchObject({
				kind: "maintenance",
				status: "scheduled",
				published: false,
				scheduledStart: "2099-08-01T02:00:00.000Z",
				scheduledEnd: "2099-08-01T03:00:00.000Z",
			})
			expect(markdown(result)).toContain("draft")

			// `completed` and `resolved` both close: maintenance stores `completed`.
			const closed = decode(
				StatusPageIncidentMutationOutput,
				await runToolDirect(rt, "post_status_page_update", {
					incident: output.incident.id,
					status: "resolved",
					message: "Done.",
				}),
			)
			expect(closed.incident.status).toBe("completed")
		}
	})

	describe("config", () => {
		const PAGE = "7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1e01"
		const withRole = (role: string, permissions: Policy.Grants = Policy.grantsOf([role])) => ({
			...rt,
			tenant: { ...rt.tenant, roles: [Schema.decodeSync(RoleName)(role)], permissions },
		})
		const admin = () => withRole("org:admin")
		beforeAll(async () => {
			const now = DateTime.nowUnsafe().epochMilliseconds
			await executeSql(
				rt.testDb,
				`INSERT INTO status_pages (id, org_id, name, slug, created_by, created_at, updated_at)
				 VALUES ($1, $2, 'Config Page', 'config-page', $3, to_timestamp($4 / 1000.0), to_timestamp($4 / 1000.0))`,
				[PAGE, rt.tenant.orgId, rt.tenant.userId, now],
			)
			await executeSql(
				rt.testDb,
				`INSERT INTO status_page_components (id, org_id, page_id, name, position, created_at, updated_at)
				 VALUES ($1, $2, $3, 'Web', 0, now(), now()), ($4, $2, $3, 'Docs', 1, now(), now())`,
				[
					"7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1e02",
					rt.tenant.orgId,
					PAGE,
					"7f0b7d0e-0b6a-4f55-9a0e-2a4b9a0c1e03",
				],
			)
		})

		it("lets an engineer change who can read the page", async () => {
			{
				const engineer = withRole("org:engineer")
				const read = await readConfig(rt, "config-page")
				const { config } = read.structuredContent
				expect(config.visibility).toBe("public")
				const applied = await runToolDirect(engineer, "apply_status_page_config", {
					page: "config-page",
					config: { ...config, visibility: "internal" },
				})
				expect(markdown(applied)).toContain("Fields changed: visibility")
				const after = await readConfig(rt, "config-page")
				expect(after.structuredContent.config.visibility).toBe("internal")
				const restored = await runToolDirect(engineer, "apply_status_page_config", {
					page: "config-page",
					config: { ...after.structuredContent.config, visibility: "public" },
				})
				expect(markdown(restored)).toContain("Fields changed: visibility")
			}
			{
				// asks for the access permission, beyond the edit one, when a config changes who can read the page
				// Engineers hold both, so the two checks only tell apart on a custom role holding the edit one.
				const engineer = withRole("org:custom", ["telemetry:read", "status_pages:edit"])
				const read = await readConfig(rt, "config-page")
				const { config } = read.structuredContent
				const refused = await runToolDirect(engineer, "apply_status_page_config", {
					page: "config-page",
					config: { ...config, visibility: "internal" },
				})
				expect(refused.isError).toBe(true)
				expect(markdown(refused)).toContain(
					`manage_status_page would change who can read the page. ${Policy.denialFor("status_pages:access").message} Leave \`visibility\` as it is, or ask someone who can.`,
				)
				expect((await readConfig(rt, "config-page")).structuredContent.config).toEqual(config)

				// The same visibility, or none, is no change: the edit permission is enough.
				const edited = await runToolDirect(engineer, "apply_status_page_config", {
					page: "config-page",
					config: { ...config, description: "Edited by an engineer." },
				})
				expect(markdown(edited)).toContain("Fields changed: description")
				const after = await readConfig(rt, "config-page")
				expect(after.structuredContent.config.visibility).toBe(config.visibility)

				const changed = await runToolDirect(admin(), "apply_status_page_config", {
					page: "config-page",
					config: { ...after.structuredContent.config, visibility: "internal" },
				})
				expect(markdown(changed)).toContain("Fields changed: visibility")
				const hidden = await readConfig(rt, "config-page")
				await runToolDirect(admin(), "apply_status_page_config", {
					page: "config-page",
					config: { ...hidden.structuredContent.config, visibility: "public" },
				})
			}
		})
	})
})

const asRole = (runtime: EvalRuntime, role: string): EvalRuntime => ({
	...runtime,
	tenant: {
		...runtime.tenant,
		roles: [Schema.decodeSync(RoleName)(role)],
		permissions: Policy.grantsOf([role]),
	},
})

describe("setting a status page up", () => {
	let setup: EvalRuntime
	beforeAll(() => {
		setup = makeEvalRuntime(undefined, undefined, {
			MAPLE_STATUS_DOMAINS_ZONE_ID: "zone-test",
			MAPLE_STATUS_DOMAINS_API_TOKEN: "token-test",
			MAPLE_STATUS_DOMAINS_CNAME_TARGET: "status-domains.maple.test",
			MAPLE_STATUS_WORKER_NAME: "maple-status-test",
		})
	})
	afterAll(async () => {
		await setup.dispose()
	})
	const admin = () => asRole(setup, "org:admin")

	it("creates a draft with a slug made from the name, then publishes it once", async () => {
		{
			const result = await runToolDirect(admin(), "create_status_page", {
				name: " Crème Status! ",
				description: "How our services are doing.",
			})
			const created = decode(CreateStatusPageOutput, result)
			expect(created.page).toMatchObject({ name: "Crème Status!", slug: "creme-status", draft: true })
			expect(created.page.id).toMatch(/^stp_/)
			expect(markdown(result)).toContain("manage_status_page action=publish")
			expect(markdown(result)).toContain('`get_status_page page="creme-status" include_config=true`')

			const config = await readConfig(admin(), "creme-status")
			expect(config.structuredContent.config).toMatchObject({
				description: "How our services are doing.",
				components: [],
			})

			const published = await runToolDirect(admin(), "publish_status_page", { page: "creme-status" })
			expect(decode(PublishStatusPageOutput, published)).toMatchObject({
				action: "published",
				page: { draft: false },
			})
			const again = await runToolDirect(admin(), "publish_status_page", { page: created.page.id })
			expect(decode(PublishStatusPageOutput, again).action).toBe("already_public")
			expect(markdown(again)).toContain("nothing changed")
		}
		{
			// sets a custom domain with its DNS records, checks it again, shows it on the page and removes it
			await runToolDirect(admin(), "create_status_page", { name: "Domain Page" })
			const set = await runToolDirect(admin(), "set_status_page_domain", {
				page: "domain-page",
				domain: " Status.Domain-Page.com ",
			})
			const output = decode(SetStatusPageDomainOutput, set)
			expect(output.action).toBe("set")
			expect(output.domain).toMatchObject({ hostname: "status.domain-page.com", status: "pending_dns" })
			expect(Arr.map(output.domain?.dnsRecords ?? [], (r) => [r.type, r.name, r.purpose])).toEqual([
				["CNAME", "status.domain-page.com", "routing"],
				["TXT", "_maple-challenge.status.domain-page.com", "ownership"],
			])
			expect(output.domain?.dnsRecords[0]?.value).toBe("status-domains.maple.test")
			const text = markdown(set)
			expect(text).toContain("Add these records")
			expect(text).toContain("_maple-challenge.status.domain-page.com")
			expect(text).toContain("The page is a draft")

			const checked = decode(
				SetStatusPageDomainOutput,
				await runToolDirect(admin(), "set_status_page_domain", {
					page: "domain-page",
					domain: "status.domain-page.com",
				}),
			)
			expect(checked.action).toBe("checked")
			expect(checked.domain?.status).toBe("pending_dns")
			expect(checked.domain?.lastError).toContain("did not find the ownership TXT record")

			const detail = await runToolDirect(setup, "get_status_page", { page: "domain-page" })
			expect(pageOf(detail).customDomain).toMatchObject({
				hostname: "status.domain-page.com",
				status: "pending_dns",
			})
			expect(markdown(detail)).toContain("status.domain-page.com is not live yet")

			const removed = await runToolDirect(admin(), "set_status_page_domain", {
				page: "domain-page",
				remove: true,
			})
			expect(decode(SetStatusPageDomainOutput, removed)).toMatchObject({
				action: "removed",
				domain: null,
			})
			const gone = pageOf(await runToolDirect(setup, "get_status_page", { page: "domain-page" }))
			expect(gone.customDomain).toBeUndefined()
			const again = await runToolDirect(admin(), "set_status_page_domain", {
				page: "domain-page",
				remove: true,
			})
			expect(decode(SetStatusPageDomainOutput, again).action).toBe("unchanged")
		}
	})
})
