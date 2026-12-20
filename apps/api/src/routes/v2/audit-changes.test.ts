import { describe, expect, it } from "vitest"
import { auditDiff, redactAuditUrl } from "./audit-changes"
import { destinationAuditDiff } from "./alert-destinations.http"

const targetDiff = auditDiff({
	fields: ["name", "url", "enabled", "labels_json"],
	summarize: { labels_json: "<updated>" },
	redact: { url: redactAuditUrl },
	writeOnly: ["auth_credentials"],
})

it("auditDiff", () => {
	{
		// diffs only the fields the payload carried
		const changes = targetDiff(
			{ name: "renamed" },
			{ name: "before", url: "https://a.test/x", enabled: true, labels_json: "{}" },
			{ name: "renamed", url: "https://b.test/y", enabled: false, labels_json: "{}" },
		)
		// `url` and `enabled` moved, but the request did not ask for them.
		expect.soft(changes).toEqual({
			fields: ["name"],
			before: { name: "before" },
			after: { name: "renamed" },
		})
	}

	// returns undefined when a touched field is unchanged
	expect
		.soft(
			targetDiff(
				{ name: "same" },
				{ name: "same", url: "https://a.test", enabled: true, labels_json: "{}" },
				{ name: "same", url: "https://a.test", enabled: true, labels_json: "{}" },
			),
		)
		.toBeUndefined()

	{
		// redacts credentials out of a changed URL
		const changes = targetDiff(
			{ url: "https://user:secret@b.test/m?token=live" },
			{ name: "n", url: "https://a.test/m", enabled: true, labels_json: "{}" },
			{ name: "n", url: "https://user:secret@b.test/m?token=live", enabled: true, labels_json: "{}" },
		)
		expect.soft(changes?.after["url"]).toBe("https://b.test/m")
		expect.soft(JSON.stringify(changes)).not.toContain("secret")
		expect.soft(JSON.stringify(changes)).not.toContain("token=live")
	}
	{
		// summarizes config blobs instead of recording their bodies
		const changes = targetDiff(
			{ labels_json: '{"team":"infra"}' },
			{ name: "n", url: "https://a.test", enabled: true, labels_json: "{}" },
			{ name: "n", url: "https://a.test", enabled: true, labels_json: '{"team":"infra"}' },
		)
		expect.soft(changes).toEqual({
			fields: ["labels_json"],
			before: { labels_json: "<updated>" },
			after: { labels_json: "<updated>" },
		})
	}
	{
		// records a write-only field as rotated whenever the payload carries it
		const changes = targetDiff(
			{ auth_credentials: "hunter2" },
			{ name: "n", url: "https://a.test", enabled: true, labels_json: "{}" },
			{ name: "n", url: "https://a.test", enabled: true, labels_json: "{}" },
		)
		expect.soft(changes).toEqual({
			fields: ["auth_credentials"],
			before: { auth_credentials: "<redacted>" },
			after: { auth_credentials: "<redacted>" },
		})
		expect.soft(JSON.stringify(changes)).not.toContain("hunter2")
	}
	{
		// merges a rotated credential into an observable diff
		const changes = targetDiff(
			{ name: "renamed", auth_credentials: "hunter2" },
			{ name: "before", url: "https://a.test", enabled: true, labels_json: "{}" },
			{ name: "renamed", url: "https://a.test", enabled: true, labels_json: "{}" },
		)
		expect.soft(changes?.fields).toEqual(["name", "auth_credentials"])
		expect.soft(changes?.after).toEqual({ name: "renamed", auth_credentials: "<redacted>" })
	}
})

describe("auditDiff opaque fields", () => {
	const knobDiff = auditDiff({
		fields: ["name"],
		opaque: ["channel_id"],
		writeOnly: ["bot_token"],
	})

	it("records a provider-side handle as touched, not as its value", () => {
		{
			const changes = knobDiff({ channel_id: "C0123" }, { name: "n" }, { name: "n" })
			expect.soft(changes).toEqual({
				fields: ["channel_id"],
				before: { channel_id: "<updated>" },
				after: { channel_id: "<updated>" },
			})
			// Not secret, but not ours to echo either — the document never returns it.
			expect.soft(JSON.stringify(changes)).not.toContain("C0123")
		}
		{
			// keeps a knob distinct from a credential in the same request
			const changes = knobDiff(
				{ name: "renamed", channel_id: "C0123", bot_token: "xoxb-secret" },
				{ name: "before" },
				{ name: "renamed" },
			)
			expect.soft(changes?.fields).toEqual(["name", "bot_token", "channel_id"])
			expect.soft(changes?.after).toEqual({
				name: "renamed",
				bot_token: "<redacted>",
				channel_id: "<updated>",
			})
		}

		// says nothing when the request carried neither
		expect.soft(knobDiff({ name: "same" }, { name: "same" }, { name: "same" })).toBeUndefined()
	})
})

describe("destinationAuditDiff", () => {
	const view = (over: Record<string, unknown> = {}) => ({
		name: "Ops",
		enabled: true,
		member_user_ids: undefined,
		...over,
	})

	it("diffs the fields a destination document echoes", () => {
		{
			const changes = destinationAuditDiff({ enabled: false }, view(), view({ enabled: false }))
			expect
				.soft(changes)
				.toEqual({ fields: ["enabled"], before: { enabled: true }, after: { enabled: false } })
		}
		{
			// never records a rotated credential's value
			const changes = destinationAuditDiff({ bot_token: "xoxb-secret" }, view(), view())
			expect.soft(changes?.fields).toEqual(["bot_token"])
			expect.soft(JSON.stringify(changes)).not.toContain("xoxb-secret")
		}

		// A webhook URL is the credential for Discord and can carry one for a plain
		// webhook, so it is withheld rather than diffed.
		{
			// treats a webhook URL as a credential
			const changes = destinationAuditDiff(
				{ webhook_url: "https://discord.test/api/webhooks/1/tok" },
				view(),
				view(),
			)
			expect.soft(changes?.after).toEqual({ webhook_url: "<redacted>" })
		}
		{
			// records a channel move as touched
			const changes = destinationAuditDiff(
				{ channel_id: "C9", channel_name: "#alerts" },
				view(),
				view(),
			)
			expect.soft(changes?.fields).toEqual(["channel_id", "channel_name"])
			expect.soft(changes?.after).toEqual({ channel_id: "<updated>", channel_name: "<updated>" })
		}

		// The pre-update document is looked up from a list; if it were missing, the
		// diff must still record what the request changed rather than nothing.
		{
			// still records a change when the previous document is unknown
			const unknown = { name: undefined, enabled: undefined, member_user_ids: undefined }
			const changes = destinationAuditDiff({ name: "Ops" }, unknown, view())
			expect
				.soft(changes)
				.toEqual({ fields: ["name"], before: { name: undefined }, after: { name: "Ops" } })
		}
	})
})
