import { BillingBalance, BillingCustomer, BillingSubscription } from "@maple/domain/http"
import { Effect, Record as Rec } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRememberedBilling,
	REMEMBERED_BILLING_PREFIX,
	rememberedCustomerOf,
	saveRememberedBilling,
} from "../../kit/billing/remembered-billing"
import { readShellFlags } from "./storage"

const customer = (subscription: ConstructorParameters<typeof BillingSubscription>[0], logs = 1) =>
	new BillingCustomer({
		id: "org_1",
		subscriptions: [new BillingSubscription(subscription)],
		balances: { logs: new BillingBalance({ granted: 100, usage: logs }) },
		flags: { bringyourowncloud: true },
	})

const LAPSED = customer({ planId: "startup", status: "expired" })

/** `localStorage` over a map, and the few browser globals `readShellFlags` reads. */
const stubBrowser = () => {
	const values = new Map<string, string>()
	const storage = {
		get length() {
			return values.size
		},
		key: (index: number) => [...values.keys()][index] ?? null,
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value),
		removeItem: (key: string) => void values.delete(key),
	}
	vi.stubGlobal("localStorage", storage)
	vi.stubGlobal("window", {
		localStorage: storage,
		sessionStorage: { getItem: () => null },
		matchMedia: () => ({ matches: false }),
	})
	vi.stubGlobal("document", { cookie: "", documentElement: { classList: { contains: () => false } } })
	return values
}

const remembered = async () => (await Effect.runPromise(readShellFlags)).rememberedBilling ?? {}

it("only an org with a banner or the trial chip is remembered", () => {
	const keeps = (value: BillingCustomer) => rememberedCustomerOf(value, 0) !== null
	expect(keeps(LAPSED)).toBe(true)
	expect(keeps(customer({ planId: "startup", status: "active", pastDue: true }))).toBe(true)
	expect(keeps(customer({ planId: "startup", status: "active" }, 90))).toBe(true)
	expect(keeps(customer({ planId: "trial", status: "active", trialEndsAt: 1 }))).toBe(true)
	expect(keeps(customer({ planId: "startup", status: "active" }))).toBe(false)
	expect(rememberedCustomerOf(LAPSED, 0)?.flags).toBeUndefined()
})

describe("remembered billing in storage", () => {
	beforeEach(() => void stubBrowser())
	afterEach(() => void vi.unstubAllGlobals())

	it("is read back at boot for its org; a broken entry is skipped", async () => {
		await Effect.runPromise(saveRememberedBilling("org_1", LAPSED))
		await Effect.runPromise(saveRememberedBilling("org_2", LAPSED))
		await Effect.runPromise(saveRememberedBilling("org_2", null))
		localStorage.setItem(`${REMEMBERED_BILLING_PREFIX}org_3`, "{not json")
		const stored = await remembered()
		expect(Rec.keys(stored)).toEqual(["org_1"])
		expect(stored["org_1"]?.customer.subscriptions).toEqual(LAPSED.subscriptions)
	})

	it("leaves on sign-out, and nothing else does", async () => {
		await Effect.runPromise(saveRememberedBilling("org_1", LAPSED))
		localStorage.setItem("maple.unrelated", "1")
		await Effect.runPromise(clearRememberedBilling)
		expect(await remembered()).toEqual({})
		expect(localStorage.getItem("maple.unrelated")).toBe("1")
	})
})
