import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutSchedule, memberId, ONCALL_NOW } from "../../../../page/alerts/shared/oncall-test-fixtures"
import { msIso } from "../../../../page/kit/alert-time"
import { isScheduleStale, overrideIssue, reconcileCalendarFeed, SCHEDULE_MAX_AGE_MS } from "./derive"
import { FEED_ON_SINCE, GAP_SCHEDULE } from "./states"

const BERLIN = "Europe/Berlin"

describe("override form", () => {
	const draft = {
		userId: memberId(1),
		startsAt: "2026-11-12T10:00",
		endsAt: "2026-11-12T09:00",
		startMs: null,
		endMs: null,
	}

	it("has to name someone, end after it starts, end in the future and stay within 90 days", () => {
		expect(overrideIssue(draft, BERLIN, ONCALL_NOW)).toEqual(
			Option.some("End the override after it starts"),
		)
		expect(
			overrideIssue(
				{ ...draft, startsAt: "2026-11-01T08:00", endsAt: "2026-11-02T08:00" },
				BERLIN,
				ONCALL_NOW,
			),
		).toEqual(Option.some("End the override in the future"))
		expect(overrideIssue({ ...draft, userId: "" }, BERLIN, ONCALL_NOW)).toEqual(
			Option.some("Pick who covers the shift"),
		)
		expect(overrideIssue({ ...draft, endsAt: "2027-03-01T09:00" }, BERLIN, ONCALL_NOW)).toEqual(
			Option.some("Keep an override to 90 days"),
		)
		expect(overrideIssue({ ...draft, endsAt: "2026-11-12T18:00" }, BERLIN, ONCALL_NOW)).toEqual(
			Option.none(),
		)
	})
})

describe("header staleness", () => {
	it("a schedule with nobody on call is read again every five minutes, not every tick", () => {
		const clock = { scheduleReadAtMs: ONCALL_NOW, scheduleAskedAtMs: null }
		expect(isScheduleStale(clock, GAP_SCHEDULE, ONCALL_NOW + 60_000)).toBe(false)
		expect(isScheduleStale(clock, GAP_SCHEDULE, ONCALL_NOW + SCHEDULE_MAX_AGE_MS)).toBe(true)
		expect(isScheduleStale(clock, null, ONCALL_NOW + SCHEDULE_MAX_AGE_MS)).toBe(false)
	})
})

describe("calendar feed reconciliation", () => {
	const made = msIso(ONCALL_NOW)
	const ours = {
		url: "https://example.test/feed.ics",
		createdAt: made,
		ended: FEED_ON_SINCE,
		isConfirmed: false,
	}
	const readWith = (createdAt?: string) => checkoutSchedule(ONCALL_NOW, [], createdAt)

	it("a read that still shows the link this page replaced is old: the new link stays", () => {
		expect(reconcileCalendarFeed(ours, readWith(FEED_ON_SINCE))).toEqual(ours)
	})

	it("a link someone else made since ends this page's", () => {
		expect(reconcileCalendarFeed(ours, readWith(msIso(ONCALL_NOW + 60_000)))).toBeNull()
	})

	it("an off this page made holds until someone else makes a link", () => {
		const off = { url: null, createdAt: null, ended: FEED_ON_SINCE, isConfirmed: false }
		expect(reconcileCalendarFeed(off, readWith())).toEqual(off)
		expect(reconcileCalendarFeed(off, readWith(FEED_ON_SINCE))).toEqual(off)
		expect(reconcileCalendarFeed(off, readWith(made))).toBeNull()
	})
})
