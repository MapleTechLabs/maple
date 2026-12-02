// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { definedFields, parityDifference, effectUiHtml } from "@maple/views/parity/render"
import { Button } from "@maple/views/kit/Button"
import { pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { saveBar, type SaveBarOptions } from "../../page/kit/save-bar"
import { AccountSectionSkeleton, AdminOnlyNotice, NoOrganization } from "./AccountSkeleton"
import { DangerRow, DangerZone } from "./DangerZone"
import { ImageDropzone, type ImageDropzoneOptions, TypeToConfirmField } from "./ImageDropzone"
import { SaveBar } from "./SaveBar"
import { MeaningBadge, StatusBadge } from "./StatusBadge"
import { meaningBadge, statusBadge } from "../../page/kit/status-badge"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/settings-form-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

describe("save bar parity", () => {
	const cases: ReadonlyArray<Omit<SaveBarOptions<string>, "onDiscard" | "onSave">> = [
		{ isDirty: true },
		{ isDirty: true, isPending: true, changeCount: 2, context: "Organization name" },
		{ isDirty: true, changeCount: 1, isSaveDisabled: true, saveLabel: "Apply", className: "mt-2" },
		{ isDirty: false, isPending: true },
		{ isDirty: false },
	]
	it.each(cases)("%o", async (options) => {
		expect(
			await parityDifference(
				(h) => h.div([], saveBar(h, { ...options, onDiscard: "d", onSave: "s" })),
				(h) => h.div.children(SaveBar(h, { ...options, onDiscard: "d", onSave: "s" })),
			),
		).toBeNull()
	})
})

describe("danger zone parity", () => {
	it("rows with and without details", async () => {
		await expectHeld((h) =>
			DangerZone(h, { id: "danger", description: ["Careful."] }, [
				DangerRow(h, {
					title: "Leave",
					description: ["You lose access."],
					action: Button(h, { size: "sm" }, ["Leave"]),
				}),
				DangerRow(h, {
					title: "Delete",
					description: ["Gone ", "for good."],
					details: h.p("Facts"),
					action: Button(h, { size: "sm", variant: "destructive" }, ["Delete"]),
				}),
			]),
		)
	})
})

describe("image dropzone parity", () => {
	type Flags = Pick<
		ImageDropzoneOptions<string>,
		"isUploading" | "isDragging" | "isReadOnly" | "hint" | "title"
	> & { readonly canRemove: boolean }
	const cases: ReadonlyArray<Flags> = [
		{ isUploading: false, isDragging: false, canRemove: false },
		{ isUploading: false, isDragging: true, canRemove: true, hint: null },
		{ isUploading: true, isDragging: false, canRemove: true, hint: "Custom hint" },
		{ isUploading: false, isDragging: false, isReadOnly: true, canRemove: true },
		{ isUploading: false, isDragging: false, canRemove: true, title: "Avatar" },
		{ isUploading: false, isDragging: false, isReadOnly: true, canRemove: false, title: "Avatar" },
	]
	it.each(cases)("%o", async ({ canRemove, ...flags }) => {
		const base = {
			...definedFields(flags),
			inputId: "logo",
			targetLabel: "Change logo",
			changeLabel: "Change",
			onPick: "pick",
			onDragOver: "over",
			onDragLeave: "leave",
		}
		await expectHeld((h) =>
			ImageDropzone(h, {
				...base,
				preview: h.span("AS"),
				onFiles: () => "files",
				...(canRemove && { onRemove: "remove" }),
			}),
		)
	})
	it("type to confirm", async () => {
		const options = { id: "confirm", expected: "Acme Shop", value: "Acme", onInput: () => "typed" }
		await expectHeld((h) => TypeToConfirmField(h, options))
	})
})

describe("account skeleton and notices parity", () => {
	it("skeleton, default and with children", async () => {
		await expectHeld((h) =>
			h.div.children(AccountSectionSkeleton(h), AccountSectionSkeleton(h, [h.p("x")])),
		)
	})
	it("no organization", async () => {
		await expectHeld((h) => NoOrganization(h, "Pick one."))
	})
	it.each([
		[true, "Ada Lovelace"],
		[true, null],
		[false, "Ada Lovelace"],
	] as const)("admin-only notice, known %s, admin %s", async (isKnownMember, adminName) => {
		const options = {
			isKnownMember,
			permission: "organization:manage" satisfies Policy.Permission,
			adminName,
			className: "mb-2",
		} as const
		await expectHeld((h) => h.div.children(AdminOnlyNotice(h, options)))
	})
})

describe("status badge parity", () => {
	it.each(["active", "expiring", "revoked", "expired", "unverified", "needs-attention"] as const)(
		"%s",
		async (status) => {
			expect(
				await parityDifference(
					(h) =>
						h.div(
							[],
							[
								statusBadge(h, status),
								statusBadge(h, status, { size: "sm", label: "In 3 days", className: "ml-1" }),
								meaningBadge(h, "broken", "Gone", { size: "sm" }),
							],
						),
					(h) =>
						h.div.children(
							StatusBadge(h, status),
							StatusBadge(h, status, { size: "sm", label: "In 3 days", className: "ml-1" }),
							MeaningBadge(h, "broken", "Gone", { size: "sm" }),
						),
				),
			).toBeNull()
		},
	)
})
