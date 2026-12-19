import { expect, it } from "vitest"
import { LruCache } from "./lru-cache"

it("does not allocate slots when caching is disabled", () => {
	const cache = new LruCache<number>(0)
	expect(cache.put(1, 1)).toBeUndefined()
	expect(cache.size).toBe(0)
	expect(cache.get(1)).toBeUndefined()
	expect(cache.values()).toEqual([])
})
