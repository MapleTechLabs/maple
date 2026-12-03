// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit /account scene tests on the native tabs: same steps, same checks.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { REVERIFICATION_CANCELLED } from "../../../../platform/clerk"
import { ShowToast } from "../../../app-requests"
import { DigestSubscriptionId, DigestSubscriptionResponse } from "@maple/domain/http"
import { emailPreferencesTabImpl } from "./email-preferences-update"
import {
	EMAIL_PREFERENCES_ENTRY,
	EmailPreferencesMessage as Prefs,
	EmailPreferencesTabDef,
	SaveDigest,
	ToggleDigest,
} from "./EmailPreferencesTab"
import { canRemove } from "./EmailsTab"
import { ADA, SUBSCRIPTION_FIELDS } from "./fixture-account"
import { PasswordMessage as Pw, PasswordTab, UpdatePassword } from "./PasswordTab"
import { ProfileMessage as Pr, ProfileTab } from "./ProfileTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const user = { ...ADA, emails: ADA.emails.slice(0, 2) }

const password = Effect.gen(function* () {
	const s = yield* Story.make(PasswordTab, {})
	s.loaded("user", user)
	return s
})
const typePassword = (next: string, confirm: string) => [
	Pw.ChangedPassword({ field: "current", value: "old-password-1" }),
	Pw.ChangedPassword({ field: "next", value: next }),
	Pw.ChangedPassword({ field: "confirm", value: confirm }),
]

describe("password tab", () => {
	it("a short or mismatched password cannot be submitted", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* password
					Arr.forEach(typePassword("short", "short"), (message) => s.send(message))
					s.send(Pw.ClickedSubmit())
					expect(s.pending).toHaveLength(0)
					s.send(Pw.ChangedPassword({ field: "next", value: "new-password-2" })).send(
						Pw.ClickedSubmit(),
					)
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("submit sends the current password, the new one and the sign-out choice", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* password
					Arr.forEach(typePassword("new-password-2", "new-password-2"), (message) =>
						s.send(message),
					)
					s.send(Pw.ClickedSubmit()).expectExact(UpdatePassword)
					expect(argsOf(s)).toEqual({
						newPassword: "new-password-2",
						currentPassword: "old-password-1",
						signOutOfOtherSessions: true,
					})
					s.resolve(UpdatePassword, Pw.FailedSubmit({ error: "Wrong password" })).expectExact(
						ShowToast,
					)
					expect(argsOf(s)).toMatchObject({ type: "error", title: "Wrong password" })
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a dismissed re-verification challenge frees the form without an error toast", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* password
					Arr.forEach(typePassword("new-password-2", "new-password-2"), (message) =>
						s.send(message),
					)
					s.send(Pw.ClickedSubmit()).expectExact(UpdatePassword)
					s.resolve(UpdatePassword, Pw.FailedSubmit({ error: REVERIFICATION_CANCELLED }))
					expect(s.pending).toHaveLength(0)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a changed password clears the fields", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* password
					Arr.forEach(typePassword("new-password-2", "new-password-2"), (message) =>
						s.send(message),
					)
					s.send(Pw.ClickedSubmit()).expectExact(UpdatePassword)
					s.resolve(UpdatePassword, Pw.SucceededSubmit({ hadPassword: true })).expectExact(
						ShowToast,
					)
					expect(argsOf(s)).toMatchObject({ type: "success", title: "Password changed" })
					s.resolve(ShowToast, Component.noop)
					expect([s.model.current, s.model.next, s.model.confirm]).toEqual(["", "", ""])
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("email addresses tab", () => {
	it("the primary address and the last verified one cannot be removed", () => {
		expect(canRemove(user, { id: "email_primary", email: "ada@acme.test", isVerified: true })).toBe(false)
		expect(canRemove(user, { id: "email_other", email: "ada@lovelace.test", isVerified: true })).toBe(
			true,
		)
		const single = {
			...user,
			primaryEmailAddressId: null,
			emails: [{ id: "only", email: "ada@acme.test", isVerified: true }],
		}
		expect(canRemove(single, { id: "only", email: "ada@acme.test", isVerified: true })).toBe(false)
	})
})

const subscription = new DigestSubscriptionResponse({
	...SUBSCRIPTION_FIELDS,
	id: DigestSubscriptionId.make("0199a0d6-0000-7000-8000-000000000001"),
})
const ENTRY = {
	email: "ada@acme.test",
	orgName: "Acme Shop",
	supportedZones: ["Europe/London"],
	browserZone: "Europe/Berlin",
}

const prefs = (saved: DigestSubscriptionResponse | null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(EmailPreferencesTabDef.make(emailPreferencesTabImpl), {
			orgId: "org_acme",
		})
		s.loaded("entry", ENTRY)
		s.loaded("subscription", saved)
		s.loaded("facets", { namespaces: [], environments: [] })
		return s
	})

describe("email preferences tab", () => {
	it("someone who never subscribed gets Monday 09:00 in the browser's zone, and a toggle records it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* prefs(null)
					s.send(Prefs.ToggledOps()).expectExact(ToggleDigest)
					expect(argsOf(s)).toMatchObject({
						isOn: false,
						enabled: false,
						fields: { timezone: "Europe/Berlin" },
					})
					s.resolve(ToggleDigest, Prefs.FailedToggle({ digest: "ops", error: "down" })).expectExact(
						ShowToast,
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("turning the web digest on keeps the ops digest's state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* prefs(subscription)
					s.send(Prefs.ToggledWeb()).expectExact(ToggleDigest)
					expect(argsOf(s)).toMatchObject({
						digest: "web",
						isOn: true,
						enabled: true,
						fields: { webAnalyticsEnabled: true },
					})
					s.resolve(ToggleDigest, Prefs.Toggled({ digest: "web", isOn: true })).expectExact(
						ShowToast,
					)
					expect(argsOf(s)).toMatchObject({ title: "Web analytics digest turned on" })
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a schedule edit is unsaved until Save sends the whole draft", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* prefs(subscription)
					s.send(Prefs.ChangedSchedule({ field: "dayOfWeek", value: "2" }))
					expect(s.model.draft.edits?.value.dayOfWeek).toBe(2)
					s.send(Prefs.ClickedSave()).expectExact(SaveDigest)
					expect(argsOf(s)).toMatchObject({
						submitted: {
							dayOfWeek: 2,
							sendHour: 9,
							timezone: "Europe/London",
							environments: ["production"],
						},
					})
					s.resolve(SaveDigest, Prefs.FailedSave({ error: "down" })).expectExact(ShowToast)
					expect(argsOf(s)).toMatchObject({
						type: "error",
						title: "Couldn't save email preferences",
					})
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Save waits while a digest toggle is in flight, so it cannot resend the old enabled state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* prefs(subscription)
					s.given({ ...EMAIL_PREFERENCES_ENTRY, isTogglingOps: true }, {})
					s.send(Prefs.ChangedSchedule({ field: "dayOfWeek", value: "2" })).send(
						Prefs.ClickedSave(),
					)
					expect(s.pending).toHaveLength(0)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("profile", () => {
	it("discard drops the name edit, so the save bar has nothing to save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(ProfileTab, {})
					s.loaded("user", user)
					s.send(Pr.ChangedFirstName({ value: "Augusta" }))
					expect(s.model.draft?.firstName).toBe("Augusta")
					s.send(Pr.ClickedDiscardName())
					expect(s.model.draft).toBeNull()
					s.send(Pr.ClickedSaveName())
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})
})
