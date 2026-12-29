// Settings > Basic settings, Appearance and Advanced: the form, its save bar, the theme, branding
// images and the page previews, as the Foldkit editor's scene tests drove them.
import { Locator } from "effect/ui/testing"

import { TrackColorPicker } from "@maple/views/kit/ColorPicker"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../model/shared/test-pages"
import { RotateEditorToken } from "./commands-writes"
import { ReadBrandingImage } from "./commands-local"
import { argsOf, drawn, entered, pendingNames, role, run, text, toastsOf } from "./editor-test-kit"

import { EditorMessage as Msg } from "./messages"

const { inside } = Locator

const APPEARANCE = { tab: "settings", section: "appearance" } as const
const BASIC = { tab: "settings", section: "basic" } as const
const ADVANCED = { tab: "settings", section: "advanced" } as const

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** The colour pickers mounted: the accent alone in Auto, all five in Light or Dark. */
const OVERRIDES = ["background", "text", "card", "border"] as const
const pickersMounted = (s: Drawn, fields: ReadonlyArray<string>) => {
	Arr.forEach(fields, (field) => {
		s.expectMount(TrackColorPicker({ triggerId: `status-page-theme-${field}-picker-trigger` }))
	})
}
const accentMounted = (s: Drawn) => pickersMounted(s, ["accent"])

const pickMode = (s: Drawn, mode: "Dark" | "Light") => {
	s.click(inside(role("group", { name: "Mode" }), role("button", { name: mode })))
	pickersMounted(s, OVERRIDES)
}

describe("settings", () => {
	it("automatic incidents show their wording and delay only once the page opens any", () =>
		expect(
			run(
				Effect.gen(function* () {
					const off = yield* drawn(
						entered(BASIC).send(Msg.ChangedSetting({ field: "autoIncidents", value: "off" }))
							.model,
						BASIC,
					)
					off.expect(role("textbox", { name: "Incident title" })).toBeAbsent()
					// A problem that holds Save back stays in sight.
					const tooLong = yield* drawn(
						entered(BASIC)
							.send(
								Msg.ChangedSetting({
									field: "autoIncidentTitle",
									value: Str.repeat(121)("a"),
								}),
							)
							.send(Msg.ChangedSetting({ field: "autoIncidents", value: "off" })).model,
						BASIC,
					)
					tooLong.expect(role("textbox", { name: "Incident title" })).toExist()
					const on = yield* drawn(entered(BASIC).model, BASIC)
					on.expect(role("textbox", { name: "Incident title" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("saves the wording, impact and delay; blank text goes back to the default", () => {
		const s = entered(BASIC)
			.send(Msg.ChangedSetting({ field: "autoIncidentTitle", value: " {component} is unavailable " }))
			.send(Msg.ChangedSetting({ field: "autoIncidentMessage", value: "  " }))
			.send(Msg.ChangedSetting({ field: "autoIncidentImpact", value: "critical" }))
			.send(Msg.ChangedSetting({ field: "autoIncidentDelay", value: "5" }))
			.send(Msg.ClickedSaveSettings())
		expect(argsOf(s, "statusPageEditor/SaveSettings")).toMatchObject({
			payload: {
				auto_incident_template: {
					title: "{component} is unavailable",
					message: null,
					impact: "critical",
					delay_minutes: 5,
				},
			},
		})
	})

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
