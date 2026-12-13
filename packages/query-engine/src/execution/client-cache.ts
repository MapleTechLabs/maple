import { canonicalJSON } from "@maple/query-client"
import { Number as Num, Clock, Effect, HashMap, Option, Ref, Array as Arr } from "effect"
import type {
	ResolvedWarehouseConfig,
	WarehouseExecutorDeps,
	WarehouseRoute,
	WarehouseSqlClient,
} from "./ports"

const MAX_ENTRIES = 256
const CLIENT_CACHE_TTL_MS = 30_000

interface Entry<A> {
	readonly value: A
	readonly configKey: string
	readonly expiresAt: number
}

const sqlClientCacheKey = (config: ResolvedWarehouseConfig): string =>
	config.kind === "tinybird"
		? canonicalJSON(["tinybird", config.host, config.token])
		: canonicalJSON([
				config.kind,
				config.url,
				config.username,
				config.password,
				config.database,
				config.headers ?? {},
			])

const putBoundedCache = <V extends { readonly expiresAt: number }>(
	cache: HashMap.HashMap<string, V>,
	key: string,
	value: V,
	nowMs: number,
): HashMap.HashMap<string, V> => {
	let next = HashMap.set(cache, key, value)
	if (HashMap.size(next) <= MAX_ENTRIES) return next
	next = HashMap.filter(next, (entry, entryKey) => entryKey === key || entry.expiresAt > nowMs)
	if (HashMap.size(next) <= MAX_ENTRIES) return next
	const evictable = Arr.filter(Array.from(HashMap.entries(next)), ([entryKey]) => entryKey !== key).sort(
		([, a], [, b]) => Num.subtract(a.expiresAt, b.expiresAt),
	)
	const excess = Num.subtract(HashMap.size(next), MAX_ENTRIES)
	for (let i = 0; i < excess && i < evictable.length; i = Num.increment(i)) {
		const victim = evictable[i]
		if (victim !== undefined) next = HashMap.remove(next, victim[0])
	}
	return next
}

/** Only completed values may cross Worker request boundaries. The host chooses the
 * partition, and a credential or header change invalidates its value immediately. */
export const makeRouteCache = <A>(ttlMs: number) => {
	const entries = Ref.makeUnsafe(HashMap.empty<string, Entry<A>>())
	return Effect.fnUntraced(function* ({ clientCacheKey, config }: WarehouseRoute) {
		const now = yield* Clock.currentTimeMillis
		const configKey = sqlClientCacheKey(config)
		const cache = yield* Ref.get(entries)
		const entry = Option.getOrUndefined(HashMap.get(cache, clientCacheKey))
		if (entry && entry.configKey === configKey && entry.expiresAt > now) {
			return { hit: true as const, value: entry.value }
		}
		return {
			hit: false as const,
			store: (value: A) =>
				Ref.update(entries, (current) =>
					putBoundedCache(
						current,
						clientCacheKey,
						{ value, configKey, expiresAt: Num.sum(now, ttlMs) },
						now,
					),
				),
		}
	})
}

export const makeClientCache = (createClient: WarehouseExecutorDeps["createClient"]) => {
	const lookup = makeRouteCache<WarehouseSqlClient>(CLIENT_CACHE_TTL_MS)
	return Effect.fnUntraced(function* (route: WarehouseRoute) {
		const cached = yield* lookup(route)
		if (cached.hit) return cached.value
		return yield* createClient(route.config).pipe(Effect.tap(cached.store))
	})
}

export type GetClient = ReturnType<typeof makeClientCache>
