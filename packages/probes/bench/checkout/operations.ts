import { setTimeout as sleep } from "node:timers/promises"

// Simulated downstream dependencies. Only the arguments distinguish the bad requests.
export async function charge(provider: string) {
	await sleep(provider === "orion" ? 85 : 2)
}

export async function route(branch: string, unavailable: boolean) {
	await sleep(2)
	if (branch === "deferred" || unavailable) throw new Error("Checkout failed")
}

export async function load(batchSize: number) {
	await sleep(Math.ceil(batchSize / 8))
}
