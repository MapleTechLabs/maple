// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Settings > Basic settings, Appearance and Advanced: the form, its save bar, the theme, branding
// images and the page previews, as the Foldkit editor's scene tests drove them.
import { Locator } from "@effect/ui/testing"
import { DEFAULT_STATUS_PAGE_THEME } from "@maple/domain/status-page"
import { TrackColorPicker } from "@maple/views/kit/ColorPicker"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../../../../page/status-pages/shared/test-pages"
import { RotateEditorToken, SaveEditorSettings } from "./commands-writes"
import { ReadBrandingImage } from "./commands-local"
import { argsOf, drawn, entered, pendingNames, role, run, text, toastsOf } from "./editor-test-kit"
import { EDITOR_PUBLIC_ID } from "./fixtures"
import { EditorMessage as Msg } from "./messages"

const { inside } = Locator

const APPEARANCE = { tab: "settings", section: "appearance" } as const
const BASIC = { tab: "settings", section: "basic" } as const
const ADVANCED = { tab: "settings", section: "advanced" } as const
const MONITORS = { tab: "settings", section: "monitors" } as const

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** The colour pickers mounted: the accent alone in Auto, all five in Light or Dark. */
const OVERRIDES = ["background", "text", "card", "border"] as const
const pickersMounted = (s: Drawn, fields: ReadonlyArray<string>) => {
	Arr.forEach(fields, (field) => {
		s.expectMount(TrackColorPicker({ triggerId: `status-page-theme-${field}-picker-trigger` }))
	})
}
const accentMounted = (s: Drawn) => pickersMounted(s, ["accent"])

/** The `srcdoc` of the frame titled `title`; "" without one. */
const srcdocOf = (s: Drawn, title: string): string =>
	Arr.head(s.all(Locator.attr("frame-title", title))).pipe(
		Option.flatMap((node) => Option.fromNullishOr(node.attrs?.srcdoc)),
		Option.getOrElse(() => ""),
	)
const pageOf = (s: Drawn) => srcdocOf(s, "Acme Status with these settings")

const pickMode = (s: Drawn, mode: "Dark" | "Light") => {
	s.click(inside(role("group", { name: "Mode" }), role("button", { name: mode })))
	pickersMounted(s, OVERRIDES)
}

describe("settings", () => {
	it("an edit raises the save bar, and a bad color blocks the save", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					s.expect(text("Unsaved changes")).toBeAbsent()
					s.type(role("textbox", { name: "Accent" }), "teal")
					s.expect(text("Unsaved changes")).toExist()
					s.expect(text("Use a hex color like #1a2b3c.")).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("a bad field in Basic settings blocks the save on Appearance too, and the bar names its section", () => {
		const edited = entered({ tab: "settings" }).send(
			Msg.ChangedSetting({ field: "name", value: " " }),
		).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(edited, APPEARANCE)
					accentMounted(s)
					s.expect(text("Fix the fields marked in Basic settings.")).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a footer link must use https before the settings save", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					s.type(role("textbox", { name: "Terms of service URL" }), "http://acme.example/terms")
					s.expect(text("Use an https URL.")).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("saving sends every field and settles once the page matches", () => {
		const s = entered({ tab: "settings" })
			.send(Msg.ChangedThemeColor({ field: "accent", value: "#1A2B3C" }))
			.send(Msg.PickedThemePreset({ preset: "paper" }))
			.send(Msg.ChangedSetting({ field: "autoIncidents", value: "publish" }))
			.send(Msg.ToggledPoweredBy())
			.send(Msg.ChangedSetting({ field: "privacyUrl", value: " https://acme.example/privacy " }))
			.send(Msg.ClickedSaveSettings())
		const theme = {
			...DEFAULT_STATUS_PAGE_THEME,
			preset: "paper",
			font: "serif",
			radius: "sm",
			accent: "#1a2b3c",
		} as const
		expect(argsOf(s, "statusPageEditor/SaveSettings")).toMatchObject({
			payload: {
				name: "Acme Status",
				slug: "acme-status",
				theme,
				show_powered_by: false,
				auto_incidents: "publish",
				website_url: null,
				privacy_url: "https://acme.example/privacy",
				terms_url: null,
			},
		})
		const saved = statusPage({
			theme,
			show_powered_by: false,
			auto_incidents: "publish",
			privacy_url: "https://acme.example/privacy",
		})
		s.resolve(SaveEditorSettings, Msg.SucceededSaveSettings({ page: saved }))
		expect(s.model.settingsEdits).toBeNull()
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ title: "Settings saved" }))
	})

	it("Auto disables the colour overrides but not the accent", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					s.expect(role("textbox", { name: "Background" })).toBeDisabled()
					s.expect(role("textbox", { name: "Text" })).toBeDisabled()
					s.expect(role("textbox", { name: "Accent" })).toBeDisabled(false)
					pickMode(s, "Dark")
					s.expect(role("textbox", { name: "Background" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("an unreadable text colour shows its contrast and blocks the save", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					pickMode(s, "Light")
					s.type(role("textbox", { name: "Text" }), "#757575")
					s.expect(
						text("Text on the background has a contrast of 4.49:1; it needs at least 4.5:1."),
					).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("the page preview is the page's own renderer, sandboxed, following the unsaved theme", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					s.expect(Locator.attr("frame-title", "Acme Status with these settings")).toHaveAttribute(
						"sandbox",
						"allow-scripts",
					)
					expect(pageOf(s)).toContain("Component 1")
					expect(pageOf(s)).toContain("color-scheme:light;")
					pickMode(s, "Dark")
					expect(pageOf(s)).toContain("color-scheme:dark;")
					s.type(role("textbox", { name: "Accent" }), "#ff0066")
					expect(pageOf(s)).toContain("--link:#ff0066")
				}),
			),
		).resolves.toBeUndefined())

	it("an uploaded favicon is read into the form; a file the API would refuse is not", () => {
		const pdf = entered(APPEARANCE).send(
			Msg.PickedBrandingImage({
				field: "faviconUrl",
				files: [new File(["%PDF"], "icon.pdf", { type: "application/pdf" })],
			}),
		)
		expect(pendingNames(pdf)).not.toContain("statusPageEditor/ReadBrandingImage")
		expect(toastsOf(pdf)).toContainEqual(expect.objectContaining({ title: "Couldn't use that image" }))
		const picked = () =>
			entered(APPEARANCE).send(
				Msg.PickedBrandingImage({
					field: "faviconUrl",
					files: [new File(["png"], "icon.png", { type: "image/png" })],
				}),
			)
		const png = picked()
		expect(pendingNames(png)).toContain("statusPageEditor/ReadBrandingImage")
		const done = Msg.CompletedReadBrandingImage({
			field: "faviconUrl",
			read: png.model.brandingRead,
			dataUrl: "data:image/png;base64,cG5n",
		})
		png.keepPending(ReadBrandingImage).send(done)
		expect(png.model.settingsEdits?.faviconUrl).toBe("data:image/png;base64,cG5n")
		// Removed while the file was still being read: the late read does not bring it back.
		const removed = picked()
		removed
			.keepPending(ReadBrandingImage)
			.send(Msg.ClickedRemoveBrandingImage({ field: "faviconUrl" }))
			.send(done)
		expect(removed.model.settingsEdits?.faviconUrl).toBe("")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(png.model, APPEARANCE)
					accentMounted(s)
					s.expect(role("button", { name: "Change favicon" })).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an image is added from its dialog: a link applies on Use link, a bad one waits", () => {
		const opened = entered(APPEARANCE).send(Msg.ClickedEditBrandingImage({ field: "logoUrl" }))
		expect(opened.model.isBrandingOpen).toBe(true)
		const openedModel = opened.model
		opened
			.send(Msg.ChangedBrandingLink({ value: " https://acme.example/logo.svg " }))
			.send(Msg.SubmittedBrandingLink())
		expect(opened.model.settingsEdits?.logoUrl).toBe("https://acme.example/logo.svg")
		expect(opened.model.isBrandingOpen).toBe(false)
		// Reopened on a linked image, the dialog starts from its link.
		expect(opened.send(Msg.ClickedEditBrandingImage({ field: "logoUrl" })).model.brandingLink).toBe(
			"https://acme.example/logo.svg",
		)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(openedModel, APPEARANCE)
					accentMounted(s)
					s.expect(role("dialog", { name: "Logo" })).toExist()
					s.expect(role("button", { name: "Upload an image" })).toExist()
					s.type(role("textbox", { name: "Link to an image" }), "http://acme.example/logo.svg")
					s.expect(text("Use an https URL.")).toExist()
					s.expect(role("button", { name: "Use link" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the branding images preview at once: the logo in the header, the favicon in the tab", () => {
		const branded = entered(APPEARANCE)
			.send(Msg.ChangedSetting({ field: "logoUrl", value: "https://acme.example/logo.svg" }))
			.send(Msg.ChangedSetting({ field: "logoDarkUrl", value: "https://acme.example/logo-dark.svg" }))
			.send(
				Msg.ChangedSetting({ field: "faviconUrl", value: "https://acme.example/favicon.png" }),
			).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(branded, APPEARANCE)
					accentMounted(s)
					s.expect(role("button", { name: "Change logo" })).toExist()
					expect(pageOf(s)).toContain(`<img src="https://acme.example/logo.svg"`)
					expect(pageOf(s)).toContain(`<link rel="icon" href="https://acme.example/favicon.png">`)
					pickMode(s, "Dark")
					expect(pageOf(s)).toContain(`<img src="https://acme.example/logo-dark.svg"`)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the sections that shape the page show it beside them, as the unsaved settings render it", () => {
		const named = entered(BASIC)
			.send(Msg.ChangedSetting({ field: "name", value: "Globex" }))
			.send(Msg.ChangedSetting({ field: "description", value: "Live status of Globex" })).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(named, APPEARANCE)
					accentMounted(s)
					const page = srcdocOf(s, "Globex with these settings")
					expect(page).toContain("<title>Globex status</title>")
					expect(page).toContain("Live status of Globex")
					expect(page).toContain("Component 1")
					const advanced = yield* drawn(entered(ADVANCED).model, ADVANCED)
					advanced.expect(role("region", { name: "Page preview" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Basic settings show no preview, and say where visitors meet the name as typed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(BASIC).model, BASIC)
					s.expect(role("region", { name: "Page preview" })).toBeAbsent()
					s.type(role("textbox", { name: "Name" }), "Globex")
					s.expect(
						text(
							'Visitors see it in the browser tab and link previews as "Globex status", and in the page header when there is no logo. It also names the page in Maple.',
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("Appearance holds the powered-by credit: it leaves the page as toggled", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					expect(pageOf(s)).toContain("Powered by")
					s.click(role("switch", { name: "Show powered by Maple" }))
					s.expect(text("Unsaved changes")).toExist()
					const toggled = yield* drawn(
						entered(APPEARANCE).send(Msg.ToggledPoweredBy()).model,
						APPEARANCE,
					)
					accentMounted(toggled)
					expect(pageOf(toggled)).not.toContain("Powered by")
				}),
			),
		).resolves.toBeUndefined())

	it("a password-protected page, saved or picked, previews the password form visitors meet", () => {
		const gate = (s: Drawn): string =>
			Arr.head(s.all(Locator.attr("title", "The password form visitors see first"))).pipe(
				Option.flatMap((node) => Option.fromNullishOr(node.attrs?.srcdoc)),
				Option.getOrElse(() => ""),
			)
		const password = { ...BASIC, page: statusPage({ visibility: "password", has_password: true }) }
		return expect(
			run(
				Effect.gen(function* () {
					const saved = yield* drawn(entered(password).model, password)
					expect(gate(saved)).toContain("This status page is password-protected")
					expect(gate(saved)).toContain("Acme Status")
					const s = yield* drawn(entered(BASIC).model, BASIC)
					s.expect(Locator.attr("title", "The password form visitors see first")).toBeAbsent()
					// Picking Password-protected previews the form before it is saved.
					s.click(role("radio", { name: "Password-protected" }))
					expect(gate(s)).toContain("This status page is password-protected")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the settings menu links each section and marks the open one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(MONITORS).model, MONITORS)
					const nav = role("navigation", { name: "Settings sections" })
					s.expect(inside(nav, role("link", { name: "Monitors" }))).toHaveAttribute(
						"aria-current",
						"page",
					)
					s.expect(inside(nav, role("link", { name: "Advanced" }))).toHaveAttribute(
						"href",
						`/status-pages/${EDITOR_PUBLIC_ID}?view=settings&section=advanced`,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a bad branding link is marked on Appearance, and the Settings save bar points there", () => {
		const edited = entered(APPEARANCE).send(
			Msg.ChangedSetting({ field: "faviconUrl", value: "http://acme.example/favicon.png" }),
		).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(edited, APPEARANCE)
					accentMounted(s)
					s.expect(text("Use an https URL.")).toExist()
					const basic = yield* drawn(edited, { tab: "settings" })
					basic.expect(text("Fix the fields marked in Appearance.")).toExist()
					basic.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the live page can show a state the page is not in, and says it is an example", () => {
		const frame = (s: Drawn): string =>
			Arr.head(s.all(Locator.tag("maple-preview-frame"))).pipe(
				Option.flatMap((node) => Option.fromNullishOr(node.attrs?.srcdoc)),
				Option.getOrElse(() => ""),
			)
		const note = text("Showing an example state. Visitors still see the live page.")
		const pick = (s: Drawn, name: string) =>
			s.click(inside(role("group", { name: "Preview state" }), role("button", { name })))
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered().model)
					s.expect(note).toBeAbsent()
					expect(frame(s)).not.toContain("Example incident")
					pick(s, "Outage")
					expect(frame(s)).toContain("Example incident")
					s.expect(note).toExist()
					// Looking only: the example is not a page edit and posts nothing.
					s.expect(text("Unsaved changes")).toBeAbsent()
					pick(s, "Maintenance")
					expect(frame(s)).toContain("Example maintenance")
					expect(frame(s)).not.toContain("Example incident")
					pick(s, "All clear")
					expect(frame(s)).not.toContain("Example maintenance")
					s.expect(note).toExist()
					pick(s, "Live")
					s.expect(note).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the preview narrows to a phone and back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered().model)
					const frame = Locator.tag("maple-preview-frame")
					const pick = (name: string) =>
						s.click(inside(role("group", { name: "Preview width" }), role("button", { name })))
					s.expect(frame).toHaveAttribute("data-width", "desktop")
					pick("Mobile")
					s.expect(frame).toHaveAttribute("data-width", "mobile")
					s.expect(text("Unsaved changes")).toBeAbsent()
					pick("Desktop")
					s.expect(frame).toHaveAttribute("data-width", "desktop")
				}),
			),
		).resolves.toBeUndefined())

	it("each color has a picker that opens on the color in effect", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(APPEARANCE).model, APPEARANCE)
					accentMounted(s)
					const accent = Locator.and(
						Locator.attr("data-slot", "color-picker-popup"),
						Locator.attr("aria-label", "Accent color"),
					)
					// Empty field: the preset's own colour, the one the placeholder names.
					s.expect(accent).toHaveAttribute("data-value", "#000000")
					s.type(role("textbox", { name: "Accent" }), "#FF0066")
					s.expect(accent).toHaveAttribute("data-value", "#ff0066")
					// Not a hex colour yet: the picker stays on the preset's.
					s.type(role("textbox", { name: "Accent" }), "teal")
					s.expect(accent).toHaveAttribute("data-value", "#000000")
					// Auto takes the overrides from the preset, so they have nothing to pick.
					s.expect(Locator.attr("aria-label", "Background color")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the first break-glass token is issued at once and shown once", () => {
		const s = entered(ADVANCED).send(Msg.ClickedRotateToken())
		expect(pendingNames(s)).toContain("statusPageEditor/RotateToken")
		s.resolve(
			RotateEditorToken,
			Msg.SucceededRotateToken({
				token: {
					id: statusPage().id,
					object: "status_page.break_glass_token",
					token: "mstat_secret_value_123456",
					token_suffix: "123456",
				},
			}),
		)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, ADVANCED)
					scene
						.expect(Locator.attr("id", "status-page-break-glass-token"))
						.toHaveValue("mstat_secret_value_123456")
					scene.click(role("button", { name: "Done" }))
					scene
						.expect(
							text("Store it outside Maple, in your password manager. It is not shown again."),
						)
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
