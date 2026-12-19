import { describe, expect, it } from "vitest"
import { Schema, Array as Arr } from "effect"
import { StatusPageComponentId } from "@maple/primitives"
import { DEFAULT_STATUS_PAGE_THEME } from "../../status-page"
import { diffStatusPageConfig, StatusPageConfig, statusPageConfigVersion } from "./status-pages"

const API = StatusPageComponentId.make("11111111-1111-4111-8111-111111111111")
const WEB = StatusPageComponentId.make("22222222-2222-4222-8222-222222222222")
const DOCS = StatusPageComponentId.make("33333333-3333-4333-8333-333333333333")
const STRAY = StatusPageComponentId.make("44444444-4444-4444-8444-444444444444")

const current = {
	name: "Acme",
	slug: "acme",
	description: null,
	website_url: null,
	logo_url: null,
	privacy_url: null,
	terms_url: null,
	show_powered_by: true,
	auto_incidents: "off",
	theme: DEFAULT_STATUS_PAGE_THEME,
	components: [
		{
			id: API,
			name: "API",
			description: null,
			group: null,
			monitor_id: null,
			manual_status: null,
			show_uptime: true,
		},
		{
			id: WEB,
			name: "Web",
			description: null,
			group: null,
			monitor_id: null,
			manual_status: null,
			show_uptime: true,
		},
		{
			id: DOCS,
			name: "Docs",
			description: null,
			group: null,
			monitor_id: null,
			manual_status: null,
			show_uptime: true,
		},
	],
} satisfies StatusPageConfig

it("diffStatusPageConfig", () => {
	{
		// reads omitted optional fields as their defaults, so a minimal copy changes nothing
		const minimal: StatusPageConfig = {
			name: "Acme",
			slug: "acme",
			components: [
				{ id: API, name: "API" },
				{ id: WEB, name: "Web" },
				{ id: DOCS, name: "Docs" },
			],
		}
		expect.soft(diffStatusPageConfig(current, minimal)).toEqual({
			fields: [],
			created: [],
			updated: [],
			deleted: [],
			reordered: false,
			unknownIds: [],
			duplicateIds: [],
		})
	}
	{
		// lists changed fields, created, updated and deleted components and a new order
		const changes = diffStatusPageConfig(current, {
			...current,
			name: "Acme Inc",
			theme: { preset: "paper" },
			components: [
				{ id: DOCS, name: "Docs" },
				{ id: API, name: "API", manual_status: "degraded" },
				{ name: "Status" },
			],
		})
		expect.soft(changes).toMatchObject({
			fields: ["name", "theme"],
			created: ["Status"],
			updated: ["API"],
			deleted: ["Web"],
			reordered: true,
		})
	}
	{
		// reads text and colours as an apply stores them, so padding or case is no change
		const changes = diffStatusPageConfig(
			{ ...current, theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: "#1a2b3c" } },
			{
				...current,
				name: " Acme ",
				description: "  ",
				theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: " #1A2B3C" },
				components: Arr.map(current.components, (component) => ({
					...component,
					name: ` ${component.name} `,
					group: "",
				})),
			},
		)
		expect.soft(changes).toMatchObject({ fields: [], updated: [] })
	}
	{
		// reports set and cleared footer links as page field changes
		const linked = { ...current, privacy_url: "https://acme.test/privacy", terms_url: " " }
		expect.soft(diffStatusPageConfig(current, linked).fields).toEqual(["privacy_url"])
		expect
			.soft(
				diffStatusPageConfig(linked, {
					...linked,
					privacy_url: null,
					terms_url: "https://acme.test/terms",
				}).fields,
			)
			.toEqual(["privacy_url", "terms_url"])
		expect.soft(statusPageConfigVersion(linked)).not.toBe(statusPageConfigVersion(current))
	}
	{
		// flags ids that are not on the page and ids listed twice
		const changes = diffStatusPageConfig(current, {
			...current,
			components: [
				{ id: API, name: "API" },
				{ id: API, name: "API again" },
				{ id: STRAY, name: "Stray" },
			],
		})
		expect.soft(changes.unknownIds).toEqual([STRAY])
		expect.soft(changes.duplicateIds).toEqual([API])
	}
	{
		// decodes public ids on the wire and refuses a component without a name
		const decode = Schema.decodeUnknownSync(StatusPageConfig)
		const encoded = Schema.encodeSync(StatusPageConfig)(current)
		expect(encoded.components[0]?.id).toMatch(/^stc_/)
		expect(decode(encoded)).toEqual(current)
		expect(() => decode({ name: "Acme", slug: "acme", components: [{ name: "" }] })).toThrow()
	}
	{
		// refuses more than 200 components
		const decode = Schema.decodeUnknownExit(StatusPageConfig)
		const document = (count: number) => ({
			name: "Acme",
			slug: "acme",
			components: Array.from({ length: count }, (_, index) => ({ name: `C${index}` })),
		})
		expect.soft(decode(document(200))._tag).toBe("Success")
		expect.soft(decode(document(201))._tag).toBe("Failure")
	}
})

describe("statusPageConfigVersion", () => {
	const version = statusPageConfigVersion(current)

	it("is the same short tag for equal documents, whatever their version key says", () => {
		expect.soft(version).toMatch(/^[0-9a-z]{1,11}$/u)
		expect.soft(statusPageConfigVersion(structuredClone(current))).toBe(version)
		expect.soft(statusPageConfigVersion({ ...current, version: "anything" })).toBe(version)

		// changes when a component changes, is added or moves
		const renamed = Arr.map(current.components, (component) =>
			component.id === API ? { ...component, name: "API v2" } : component,
		)
		expect.soft(statusPageConfigVersion({ ...current, components: renamed })).not.toBe(version)
		expect
			.soft(
				statusPageConfigVersion({ ...current, components: [...current.components, { name: "New" }] }),
			)
			.not.toBe(version)
		expect
			.soft(statusPageConfigVersion({ ...current, components: [...current.components].reverse() }))
			.not.toBe(version)

		// ignores key order
		const reordered: StatusPageConfig = {
			components: Arr.map(current.components, (component) => ({
				show_uptime: component.show_uptime,
				manual_status: component.manual_status,
				monitor_id: component.monitor_id,
				group: component.group,
				description: component.description,
				name: component.name,
				id: component.id,
			})),
			theme: {
				font: DEFAULT_STATUS_PAGE_THEME.font,
				radius: DEFAULT_STATUS_PAGE_THEME.radius,
				appearance: DEFAULT_STATUS_PAGE_THEME.appearance,
				preset: DEFAULT_STATUS_PAGE_THEME.preset,
			},
			auto_incidents: current.auto_incidents,
			show_powered_by: current.show_powered_by,
			terms_url: current.terms_url,
			privacy_url: current.privacy_url,
			logo_url: current.logo_url,
			website_url: current.website_url,
			description: current.description,
			slug: current.slug,
			name: current.name,
		}
		expect.soft(statusPageConfigVersion(reordered)).toBe(version)

		// ignores differences an apply would normalize away: padding, blanks, hex case, defaults
		const accented = { ...current, theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: "#1a2b3c" } }
		expect
			.soft(
				statusPageConfigVersion({
					...accented,
					name: " Acme ",
					description: "  ",
					theme: { ...DEFAULT_STATUS_PAGE_THEME, accent: " #1A2B3C" },
					components: Arr.map(current.components, (component) => ({
						id: component.id,
						name: ` ${component.name}`,
					})),
				}),
			)
			.toBe(statusPageConfigVersion(accented))
	})
})
