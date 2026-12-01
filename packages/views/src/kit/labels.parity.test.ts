import type { ChatConnectorManifest } from "@maple/chat-platform/manifests"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { flowIcon } from "../service-map/trace-flow/flow-icon"
import { docsLink } from "../ui/docs-link"
import { httpMethodBadge } from "../ui/http-method-badge"
import { httpSpanLabel } from "../ui/http-span-label"
import { identityLabel } from "../ui/identity-label"
import { manifestGlyph } from "../ui/manifest-glyph"
import { middleTruncate } from "../ui/middle-truncate"
import { navRailRow } from "../ui/nav-rail-row"
import { personAvatar, personAvatarStack, personCard, personLabel } from "../ui/person-avatar"
import { serviceLabel } from "../ui/service-label"
import { toneGlyph } from "../ui/tone-glyph"
import { servicePills, traceIdBadge, traceStatusBadge } from "../ui/trace-badges"
import { truncatedId } from "../ui/truncated-id"
import { truncatedText } from "../ui/truncated-text"
import { DocsLink } from "./DocsLink"
import { FlowIcon } from "./FlowIcon"
import { HttpMethodBadge } from "./HttpMethodBadge"
import { HttpSpanLabel, type HttpSpanLabelOptions } from "./HttpSpanLabel"
import { IdentityLabel } from "./IdentityLabel"
import { ManifestGlyph } from "./ManifestGlyph"
import { MiddleTruncate } from "./MiddleTruncate"
import { NavRailButton, NavRailRow } from "./NavRailRow"
import { PersonAvatar, PersonAvatarStack, PersonCard, PersonLabel } from "./PersonAvatar"
import { ServiceLabel } from "./ServiceLabel"
import { ToneGlyph, type ToneGlyphOptions } from "./ToneGlyph"
import { ServicePills, TraceIdBadge, TraceStatusBadge } from "./TraceBadges"
import { TruncatedId } from "./TruncatedId"
import { TruncatedText } from "./TruncatedText"

describe("person avatar parity", () => {
	it("avatar sizes, images and classes", async () => {
		for (const options of [
			{ name: "Ada Lovelace" },
			{ name: "grace", size: "xs", className: "ring-1" },
			{ name: "Linus Torvalds", size: "md", imageUrl: "https://example.com/a.png" },
		] as const) {
			expect(
				await parityDifference(
					(h) => personAvatar(h, options),
					(h) => PersonAvatar(h, options),
				),
			).toBeNull()
		}
	})

	it("label with and without a detail line", async () => {
		for (const options of [
			{ name: "Ada Lovelace" },
			{ name: "Ada Lovelace", detail: "until Mon 09:00", size: "xs", imageUrl: "/a.png" },
		] as const) {
			expect(
				await parityDifference(
					(h) => personLabel(h, options),
					(h) => PersonLabel(h, options),
				),
			).toBeNull()
		}
	})

	it("card with and without a detail", async () => {
		for (const person of [
			{ name: "Ada Lovelace" },
			{ name: "Ada Lovelace", detail: "ada@example.com", imageUrl: "/a.png" },
		]) {
			expect(
				await parityDifference(
					(h) => personCard(h, person),
					(h) => PersonCard(h, person),
				),
			).toBeNull()
		}
	})

	it("stack under the cap, over it, and with a smaller max", async () => {
		const people = [
			{ name: "Ada Lovelace", detail: "ada@example.com" },
			{ name: "Grace Hopper", imageUrl: "/g.png" },
			{ name: "Alan Turing" },
			{ name: "Edsger Dijkstra" },
			{ name: "Barbara Liskov" },
		]
		for (const options of [
			{ people: people.slice(0, 2), total: 2, label: "Assignees" },
			{ people, total: 9, label: "Viewers" },
			{ people, total: 5, max: 2, label: "Viewers" },
		]) {
			expect(
				await parityDifference(
					(h) => personAvatarStack(h, options),
					(h) => PersonAvatarStack(h, options),
				),
			).toBeNull()
		}
	})
})

describe("identity label parity", () => {
	it("lines with and without a class", async () => {
		for (const className of [undefined, "max-w-40"]) {
			expect(
				await parityDifference(
					(h) => identityLabel(h, ["Acme", h.span([], ["us-east-1"])], className),
					(h) => IdentityLabel(h, className).children("Acme", h.span.children("us-east-1")),
				),
			).toBeNull()
		}
	})
})

describe("truncation parity", () => {
	it("middle truncate: short, long, mono, custom tail", async () => {
		for (const options of [
			{ text: "checkout" },
			{ text: "checkout-service-production-eu" },
			{ text: "a-very-long-route/with/segments/and/ids", tail: 16, mono: true, className: "text-xs" },
			{ text: "exactly-thirteen", tail: 15 },
		]) {
			expect(
				await parityDifference(
					(h) => middleTruncate(h, options),
					(h) => MiddleTruncate(h, options),
				),
			).toBeNull()
		}
	})

	it("truncated text: title, overflow and no tooltip, mono, own children", async () => {
		for (const options of [
			{ text: "GET /api/users" },
			{ text: "GET /api/users", tooltip: "overflow", mono: true },
			{ text: "GET /api/users", tooltip: "none", className: "max-w-40" },
		] as const) {
			expect(
				await parityDifference(
					(h) => truncatedText(h, options),
					(h) => TruncatedText(h, options),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => truncatedText(h, { text: "full" }, [h.b([], ["bold"])]),
				(h) => TruncatedText(h, { text: "full" }, [h.b.children("bold")]),
			),
		).toBeNull()
	})

	it("truncated id: kinds, length, ellipsis and the copy button", async () => {
		for (const options of [
			{ value: "4bf92f3577b34da6a3ce929d0e0e4736" },
			{ value: "4bf92f3577b34da6a3ce929d0e0e4736", kind: "trace", length: 12, ellipsis: false },
			{ value: "9f1c2ab", kind: "sha", className: "text-xs" },
		] as const) {
			expect(
				await parityDifference(
					(h) => truncatedId(h, options),
					(h) => TruncatedId(h, options),
				),
			).toBeNull()
		}
		for (const status of ["idle", "copied", "error"] as const) {
			for (const kind of ["span", "sha"] as const) {
				expect(
					await parityDifference(
						(h) =>
							truncatedId(h, {
								value: "00f067aa0ba902b7",
								kind,
								className: "gap-2",
								copy: { status, onClick: "Copied" },
							}),
						(h) =>
							TruncatedId(h, {
								value: "00f067aa0ba902b7",
								kind,
								className: "gap-2",
								copy: { status, onClick: "Copied" },
							}),
					),
				).toBeNull()
			}
		}
	})
})

describe("service and HTTP labels parity", () => {
	it("service label: each truncate mode, dot size, type and trailing", async () => {
		for (const options of [
			{ serviceName: "checkout" },
			{ serviceName: "checkout-service-production", truncate: "middle", dot: "lg", size: "lg" },
			{
				serviceName: "checkout",
				truncate: "none",
				tone: "muted",
				weight: "medium",
				className: "shrink-0",
			},
		] as const) {
			expect(
				await parityDifference(
					(h) => serviceLabel(h, options),
					(h) => ServiceLabel(h, options),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => serviceLabel(h, { serviceName: "api" }, [h.span([], ["v2"])]),
				(h) => ServiceLabel(h, { serviceName: "api" }, [h.span.children("v2")]),
			),
		).toBeNull()
	})

	it("method badge: known and unknown methods, leading glyph, class", async () => {
		for (const method of ["GET", "POST", "DELETE", "BREW"]) {
			expect(
				await parityDifference(
					(h) => httpMethodBadge(h, { method, className: "ml-1" }),
					(h) => HttpMethodBadge(h, { method, className: "ml-1" }),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => httpMethodBadge(h, { method: "PUT", leading: h.i([], ["→"]) }),
				(h) => HttpMethodBadge(h, { method: "PUT", leading: h.i.children("→") }),
			),
		).toBeNull()
	})

	it("span label: plain span, server route, outgoing client, no route", async () => {
		const cases: ReadonlyArray<HttpSpanLabelOptions> = [
			{ spanName: "process-batch", className: "w-40", textClassName: "text-xs" },
			{
				spanName: "GET /users/:id",
				spanAttributes: { "http.request.method": "GET", "http.route": "/users/:id" },
				spanKind: "SPAN_KIND_SERVER",
			},
			{
				spanName: "POST",
				spanAttributes: {
					"http.request.method": "POST",
					"url.full": "https://api.example.com/v1/orders/created/with/a/long/path",
				},
				spanKind: "SPAN_KIND_CLIENT",
				textClassName: "text-xs",
			},
			{
				spanName: "GET",
				spanAttributes: { "http.request.method": "GET" },
				spanKind: "SPAN_KIND_SERVER",
			},
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => httpSpanLabel(h, options),
					(h) => HttpSpanLabel(h, options),
				),
			).toBeNull()
		}
	})
})

describe("glyphs and links parity", () => {
	it("tone glyph sizes and tones", async () => {
		const cases: ReadonlyArray<ToneGlyphOptions> = [
			{ iconName: "CircleWarningIcon", tone: "crit" },
			{ iconName: "PulseIcon", tone: "info", size: "sm", className: "mt-0.5" },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => toneGlyph(h, options),
					(h) => ToneGlyph(h, options),
				),
			).toBeNull()
		}
	})

	it("manifest glyph: brand fills, monochrome, class", async () => {
		const icon: ChatConnectorManifest["icon"] = {
			viewBox: "0 0 24 24",
			paths: [{ d: "M0 0h12v12H0z", fill: "#E01E5A" }, { d: "M12 12h12v12H12z" }],
		}
		for (const options of [{}, { monochrome: true, className: "text-foreground" }]) {
			expect(
				await parityDifference(
					(h) => manifestGlyph(h, icon, 20, options),
					(h) => ManifestGlyph(h, icon, 20, options),
				),
			).toBeNull()
		}
	})

	it("flow icons over their own trees", async () => {
		for (const name of ["DatabaseIcon", "CloudflareIcon", "RedisIcon"] as const) {
			expect(
				await parityDifference(
					(h) => flowIcon(h, name, { size: 14, className: "text-muted-foreground" }),
					(h) => FlowIcon(h, name, { size: 14, className: "text-muted-foreground" }),
				),
			).toBeNull()
		}
	})

	it("docs link with the default and a custom label", async () => {
		expect(
			await parityDifference(
				(h) => docsLink(h, "https://maple.dev/docs"),
				(h) => DocsLink(h, "https://maple.dev/docs"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => docsLink(h, "https://maple.dev/docs/logs", "Logs docs"),
				(h) => DocsLink(h, "https://maple.dev/docs/logs", "Logs docs"),
			),
		).toBeNull()
	})

	it("nav rail row: active and idle links, tab buttons", async () => {
		for (const isActive of [true, false]) {
			expect(
				await parityDifference(
					(h) => navRailRow(h, { isActive, href: "/settings/members" }, ["Members"]),
					(h) => NavRailRow(h, { isActive, href: "/settings/members" }).children("Members"),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) => navRailRow(h, { isActive, onClick: "Picked" }, ["Members"]),
					(h) => NavRailButton(h, { isActive }).on("click", "Picked").children("Members"),
				),
			).toBeNull()
		}
	})
})

describe("trace badges parity", () => {
	it("status badge: no code, 2xx, 3xx, 4xx, 5xx", async () => {
		for (const options of [
			{ hasError: false },
			{ hasError: true, httpStatusCode: null, className: "ml-1" },
			{ hasError: false, httpStatusCode: 200 },
			{ hasError: false, httpStatusCode: 302, className: "ml-1" },
			{ hasError: false, httpStatusCode: 404 },
			{ hasError: true, httpStatusCode: 503 },
		]) {
			expect(
				await parityDifference(
					(h) => traceStatusBadge(h, options),
					(h) => TraceStatusBadge(h, options),
				),
			).toBeNull()
		}
	})

	it("service pills: none, a few, more than three, a separate tooltip list", async () => {
		const services = ["api", "checkout", "payments", "worker", "db"]
		for (const [shown, tooltip] of [
			[[], undefined],
			[services.slice(0, 2), undefined],
			[services, undefined],
			[services.slice(0, 3), services],
		] as const) {
			expect(
				await parityDifference(
					(h) => h.div([], [servicePills(h, shown, tooltip)]),
					(h) => h.div.children(ServicePills(h, shown, tooltip)),
				),
			).toBeNull()
		}
	})

	it("trace id badge: sizes, with and without a copy", async () => {
		for (const options of [{}, { size: "sm", className: "max-w-40" }, { onCopy: "Copied" }] as const) {
			expect(
				await parityDifference(
					(h) => traceIdBadge(h, "4bf92f3577b34da6", options),
					(h) => TraceIdBadge(h, "4bf92f3577b34da6", options),
				),
			).toBeNull()
		}
	})
})
