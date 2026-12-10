import { describe, expect, test } from "vitest"
import { describeNotice, type ShownData, UNKNOWN_SHOWN } from "./status"

// The stale-data notice, as `shell/stale-notice.test.ts` held the Foldkit root's.
const NOW = Date.parse("2026-10-01T12:00:00Z")
const timeFormat = { locale: "en-US", timeZone: "UTC" }
const stale = (atMs: number, refreshFailed = false): ShownData => ({
	shownAsOfMs: atMs,
	staleAsOfMs: atMs,
	refreshFailed,
})
const notice = (shown: ShownData, flags: Readonly<{ isDisconnected?: boolean; isBusy?: boolean }> = {}) =>
	describeNotice({
		isDisconnected: flags.isDisconnected ?? false,
		isBusy: flags.isBusy ?? false,
		shown,
		nowMs: NOW,
		timeFormat,
	})

describe("stale data notice", () => {
	test("a stand-in from an older window says it is loading newer results", () => {
		expect(notice(stale(NOW - 3_600_000))?.text).toBe(
			"Loading newer results. Showing results from 11:00 AM.",
		)
	})

	test("a busy server and a gone one say so; only the gone one offers Try again", () => {
		expect(notice(stale(NOW - 3_600_000), { isBusy: true })).toEqual({
			tone: "warn",
			text: "Maple Local is busy. Showing results from 11:00 AM.",
			isRetrying: false,
		})
		expect(notice(stale(NOW - 3_600_000), { isDisconnected: true })?.isRetrying).toBe(true)
	})

	test("nothing older than asked for needs no notice; a gone server always says so", () => {
		expect(notice(UNKNOWN_SHOWN)).toBeNull()
		expect(notice(UNKNOWN_SHOWN, { isBusy: true })).toBeNull()
		expect(notice(UNKNOWN_SHOWN, { isDisconnected: true })).toEqual({
			tone: "crit",
			text: "Can't reach Maple Local.",
			isRetrying: true,
		})
	})

	test("an older day shows its date; a failed refresh offers Try again", () => {
		expect(notice(stale(NOW - 26 * 3_600_000))?.text).toBe(
			"Loading newer results. Showing results from Sep 30, 10:00 AM.",
		)
		expect(notice(stale(NOW - 60_000, true))).toEqual({
			tone: "warn",
			text: "Couldn't refresh. Showing results from 11:59 AM.",
			isRetrying: true,
		})
	})
})
