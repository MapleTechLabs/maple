// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { definedFields, parityDifference } from "@maple/views/parity/render"
import { button } from "@maple/views/ui/button"
import { Button } from "@maple/views/kit/Button"
import { describe, expect, it } from "vitest"
import { dangerRow, dangerZone } from "../../page/kit/danger-zone"
import { imageDropzone, typeToConfirmField } from "../../page/kit/image-dropzone"
import { saveBar, type SaveBarOptions } from "../../page/kit/save-bar"
import { accountSectionSkeleton, noOrganization } from "../../page/settings/kit/account-skeleton"
import { adminOnlyNotice } from "../../page/settings/kit/members"
import { AccountSectionSkeleton, AdminOnlyNotice, NoOrganization } from "./AccountSkeleton"
import { DangerRow, DangerZone } from "./DangerZone"
import { ImageDropzone, type ImageDropzoneOptions, TypeToConfirmField } from "./ImageDropzone"
import { SaveBar } from "./SaveBar"
import { MeaningBadge, StatusBadge } from "./StatusBadge"
import { meaningBadge, statusBadge } from "../../page/kit/status-badge"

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
		expect(
			await parityDifference(
				(h) =>
					dangerZone(h, { id: "danger", description: ["Careful."] }, [
						dangerRow(h, {
							title: "Leave",
							description: ["You lose access."],
							action: button(h, { size: "sm" }, ["Leave"]),
						}),
						dangerRow(h, {
							title: "Delete",
							description: ["Gone ", "for good."],
							details: h.p([], ["Facts"]),
							action: button(h, { size: "sm", variant: "destructive" }, ["Delete"]),
						}),
					]),
				(h) =>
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
			),
		).toBeNull()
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
		expect(
			await parityDifference(
				(h) =>
					imageDropzone(h, {
						...base,
						preview: h.span([], ["AS"]),
						onFiles: () => "files",
						...(canRemove && { onRemove: "remove" }),
					}),
				(h) =>
					ImageDropzone(h, {
						...base,
						preview: h.span("AS"),
						onFiles: () => "files",
						...(canRemove && { onRemove: "remove" }),
					}),
			),
		).toBeNull()
	})
	it("type to confirm", async () => {
		const options = { id: "confirm", expected: "Acme Shop", value: "Acme", onInput: () => "typed" }
		expect(
			await parityDifference(
				(h) => typeToConfirmField(h, options),
				(h) => TypeToConfirmField(h, options),
			),
		).toBeNull()
	})
})

describe("account skeleton and notices parity", () => {
	it("skeleton, default and with children", async () => {
		expect(
			await parityDifference(
				(h) => h.div([], [accountSectionSkeleton(h), accountSectionSkeleton(h, [h.p([], ["x"])])]),
				(h) => h.div.children(AccountSectionSkeleton(h), AccountSectionSkeleton(h, [h.p("x")])),
			),
		).toBeNull()
	})
	it("no organization", async () => {
		expect(
			await parityDifference(
				(h) => noOrganization(h, "Pick one."),
				(h) => NoOrganization(h, "Pick one."),
			),
		).toBeNull()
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
		expect(
			await parityDifference(
				(h) => h.div([], adminOnlyNotice(h, options)),
				(h) => h.div.children(AdminOnlyNotice(h, options)),
			),
		).toBeNull()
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
