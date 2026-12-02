// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// With a session (Clerk), the editor follows four permissions: `status_pages:edit` (the page, its
// components and settings), `status_page_incidents:post` (incidents and maintenance),
// `status_pages:access` (who can view) and `status_pages:break_glass` (the token).
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { component, incident, incidentId, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { drawn, entered, pendingNames, role, run, text } from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

type Row = readonly [
	preset: Parameters<typeof Policy.grantsOf>[0][number],
	canEdit: boolean,
	canPost: boolean,
	canAccess: boolean,
	canBreakGlass: boolean,
]

const PRESETS: ReadonlyArray<Row> = [
	["org:analyst", false, false, false, false],
	["org:member", false, true, false, false],
	["org:engineer", true, true, true, false],
	["org:admin", true, true, true, true],
]

const BASIC = { tab: "settings", section: "basic" } as const
const MONITORS = { tab: "settings", section: "monitors" } as const

describe("status page editor grants", () => {
	it.each(PRESETS)("%s: the page and its components follow status_pages:edit", (preset, canEdit) => {
		const grants = Policy.grantsOf([preset])
		const draft = { page: statusPage({ draft: true, published_at: null }), grants }
		const saved = entered({ ...BASIC, grants })
			.send(Msg.ChangedSetting({ field: "name", value: "Acme Cloud" }))
			.send(Msg.ClickedSaveSettings())
		expect(pendingNames(saved).includes("statusPageEditor/SaveSettings")).toBe(canEdit)
		const published = entered(draft).send(Msg.ClickedPublish())
		expect(pendingNames(published).includes("statusPageEditor/Publish")).toBe(canEdit)
		const added = entered({ ...MONITORS, grants }).send(Msg.ClickedAddComponent())
		expect(added.model.panel?._tag === "Add").toBe(canEdit)
		return expect(
			run(
				Effect.gen(function* () {
					const page = yield* drawn(entered(draft).model, draft)
					page.expect(role("button", { name: "Publish page" })).toBeDisabled(!canEdit)
					const monitors = yield* drawn(entered({ ...MONITORS, grants }).model, {
						...MONITORS,
						grants,
					})
					monitors.expect(role("button", { name: "Add monitors" })).toBeDisabled(!canEdit)
					monitors.expect(role("button", { name: "Reorder Component 1" })).toBeDisabled(!canEdit)
					const basic = yield* drawn(entered({ ...BASIC, grants }).model, { ...BASIC, grants })
					basic.expect(role("textbox", { name: "Name" })).toBeDisabled(!canEdit)
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each(PRESETS)(
		"%s: incidents and maintenance follow status_page_incidents:post",
		(preset, _edit, canPost) => {
			const grants = Policy.grantsOf([preset])
			const fixture = {
				tab: "incidents",
				grants,
				components: [component(1)],
				incidents: [incident(1, { published: false })],
			}
			return expect(
				run(
					Effect.gen(function* () {
						const empty = yield* drawn(entered({ tab: "incidents", grants }).model, {
							tab: "incidents",
							grants,
						})
						empty.expect(role("button", { name: "Declare incident" })).toBeDisabled(!canPost)
						const opened = entered(fixture).send(
							Msg.ClickedIncident({ incidentId: incidentId(1) }),
						)
						const sheet = yield* drawn(opened.model, fixture)
						sheet.expect(role("button", { name: "Publish" })).toBeDisabled(!canPost)
						sheet.expect(role("button", { name: "Post update" })).toBeDisabled(!canPost)
						sheet.expect(role("button", { name: "Edit details" })).toBeDisabled(!canPost)
						sheet.expect(role("button", { name: "Delete incident" })).toBeDisabled(!canPost)
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it.each(PRESETS)(
		"%s: who can view follows status_pages:access with status_pages:edit",
		(preset, canEdit, _post, canAccess) => {
			const grants = Policy.grantsOf([preset])
			const picked = entered({ ...BASIC, grants }).send(
				Msg.PickedVisibility({ visibility: "password" }),
			)
			expect(picked.model.visibilityDraft === "password").toBe(canAccess)
			return expect(
				run(
					Effect.gen(function* () {
						const s = yield* drawn(entered({ ...BASIC, grants }).model, { ...BASIC, grants })
						s.expect(role("radio", { name: "Password-protected" })).toBeDisabled(
							!(canAccess && canEdit),
						)
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it.each(PRESETS)("%s: the break-glass token follows status_pages:break_glass", (preset, ...rest) => {
		const canBreakGlass = rest[3]
		const grants = Policy.grantsOf([preset])
		const rotated = entered({ tab: "live", grants }).send(Msg.ClickedRotateToken())
		expect(pendingNames(rotated).includes("statusPageEditor/RotateToken")).toBe(canBreakGlass)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered({ tab: "live", grants }).model, { tab: "live", grants })
					s.expect(role("button", { name: "Get break-glass token" }))[
						canBreakGlass ? "toExist" : "toBeAbsent"
					]()
					s.expect(text("Ask an org admin to issue one."))[
						canBreakGlass ? "toBeAbsent" : "toExist"
					]()
				}),
			),
		).resolves.toBeUndefined()
	})
})
