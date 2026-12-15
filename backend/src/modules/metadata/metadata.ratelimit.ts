/**
 * Request pacing for the metadata sources.
 *
 * The sites the editor reads from ban first and ask questions later, so every
 * outbound metadata request goes through this module: one in-flight request per
 * source at a time, a configurable gap between requests to the same source, and
 * an automatic cooldown whenever a source answers 429/403/5xx or sends a
 * Retry-After header.
 *
 * Three knobs matter:
 *  - the per-source gap (`METADATA_RATE_<SOURCE>_MS`, see DEFAULT_INTERVALS);
 *  - the cooldown length after a block (`METADATA_COOLDOWN_MS`, 15 minutes);
 *  - an optional "fast mode" that divides the gaps for a few minutes. It expires
 *    by itself and never overrides a cooldown a site explicitly asked for.
 *
 * State is in memory only: restarting the backend forgets cooldowns.
 */

export type RateLimitBucketSnapshot = {
    key: string
    label: string
    /** The configured gap at normal speed. */
    minIntervalMs: number
    /** The gap actually in force right now (fast mode divides it). */
    effectiveIntervalMs: number
    nextAllowedAt: number | null
    blockedUntil: number | null
    blockReason: string | null
    lastStatus: number | null
    lastRequestAt: number | null
    requestCount: number
}

export type RateLimitSnapshot = {
    cooldownMs: number
    defaultIntervalMs: number
    imageIntervalMs: number
    boost: RateLimitBoostState
    buckets: RateLimitBucketSnapshot[]
}

export type RateLimitBoostState = {
    active: boolean
    factor: number
    expiresAt: number | null
    remainingMs: number
    maxMs: number
}

type Bucket = {
    key: string
    label: string
    nextAllowedAt: number
    blockedUntil: number
    blockReason: string | null
    consecutiveBlocks: number
    lastStatus: number | null
    lastRequestAt: number | null
    requestCount: number
}

const MIN_INTERVAL_FLOOR_MS = 250
const DEFAULT_INTERVAL_MS = 3_000
const DEFAULT_IMAGE_INTERVAL_MS = 1_500
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000
const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000
const DEFAULT_BOOST_FACTOR = 4
const MAX_BOOST_FACTOR = 20
const DEFAULT_BOOST_MS = 10 * 60 * 1000
const MAX_BOOST_MS = 60 * 60 * 1000

/**
 * Conservative defaults. These are deliberately slow: the whole point is to
 * stay under the radar on sites that ban an IP for a burst of requests. JavDB
 * and JavBus serve one page per code but JavDB needs a search plus a detail
 * fetch, so its gap has to be the widest.
 */
const DEFAULT_INTERVALS: Record<string, number> = {
    javdb: 9_000,
    javbus: 5_000,
    jav321: 5_000,
    r18dev: 3_000,
    image: DEFAULT_IMAGE_INTERVAL_MS,
}

/** Sources that answer 403 when they are unhappy with the caller's IP. */
const BLOCK_STATUSES = new Set([403, 429, 502, 503, 520, 521, 522, 523, 524])

const buckets = new Map<string, Bucket>()
/** Tail of the per-source promise chain, which is what serialises requests. */
const chains = new Map<string, Promise<unknown>>()

let boostFactor = DEFAULT_BOOST_FACTOR
let boostExpiresAt = 0

const positiveInt = (value: string | undefined, fallback: number) => {
    const parsed = Number.parseInt(value ?? "", 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const envKeyFor = (key: string) =>
    `METADATA_RATE_${key
        .split(":")[0]
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")}_MS`

export const getConfiguredCooldownMs = () =>
    Math.min(
        Math.max(positiveInt(process.env.METADATA_COOLDOWN_MS, DEFAULT_COOLDOWN_MS), 30_000),
        MAX_COOLDOWN_MS
    )

export const getImageIntervalMs = () =>
    Math.max(
        positiveInt(
            process.env.METADATA_RATE_IMAGE_MS,
            DEFAULT_INTERVALS.image ?? DEFAULT_IMAGE_INTERVAL_MS
        ),
        MIN_INTERVAL_FLOOR_MS
    )

export const getDefaultIntervalMs = () =>
    Math.max(
        positiveInt(process.env.METADATA_RATE_DEFAULT_MS, DEFAULT_INTERVAL_MS),
        MIN_INTERVAL_FLOOR_MS
    )

/**
 * The configured gap for one source, before fast mode is applied.
 *
 * A key may be namespaced ("image:cdn.example.com") so every cover host shares
 * the image gap while still keeping its own request queue.
 */
export const getMinIntervalMs = (key: string) => {
    const namespace = key.split(":")[0]
    const fallback =
        namespace === "image"
            ? (DEFAULT_INTERVALS.image ?? DEFAULT_IMAGE_INTERVAL_MS)
            : (DEFAULT_INTERVALS[namespace] ?? getDefaultIntervalMs())

    return Math.max(
        positiveInt(process.env[envKeyFor(key)], fallback),
        MIN_INTERVAL_FLOOR_MS
    )
}

const getBoost = (): RateLimitBoostState => {
    const now = Date.now()

    if (boostExpiresAt && now >= boostExpiresAt) {
        boostExpiresAt = 0
        boostFactor = DEFAULT_BOOST_FACTOR
    }

    const active = boostExpiresAt > now

    return {
        active,
        factor: active ? boostFactor : 1,
        expiresAt: active ? boostExpiresAt : null,
        remainingMs: active ? boostExpiresAt - now : 0,
        maxMs: Math.min(
            Math.max(positiveInt(process.env.METADATA_BOOST_MAX_MS, MAX_BOOST_MS), 60_000),
            MAX_BOOST_MS
        ),
    }
}

export const getBoostFactor = () => {
    const boost = getBoost()
    return boost.active ? boost.factor : 1
}

/** The gap actually applied right now, after fast mode. */
export const getEffectiveIntervalMs = (key: string) =>
    Math.max(
        MIN_INTERVAL_FLOOR_MS,
        Math.round(getMinIntervalMs(key) / getBoostFactor())
    )

export const startBoost = (options?: { minutes?: number; factor?: number }) => {
    const maxMs = getBoost().maxMs
    const requestedMinutes = options?.minutes
    const minutes = Number.isFinite(requestedMinutes)
        ? Math.min(Math.max(requestedMinutes as number, 1), maxMs / 60_000)
        : Math.min(DEFAULT_BOOST_MS, maxMs) / 60_000

    const configuredFactor = positiveInt(
        process.env.METADATA_BOOST_FACTOR,
        DEFAULT_BOOST_FACTOR
    )
    const factor = Math.min(
        Math.max(Math.round(options?.factor ?? configuredFactor), 1),
        MAX_BOOST_FACTOR
    )

    boostFactor = factor
    boostExpiresAt = Date.now() + minutes * 60_000

    return getBoost()
}

export const stopBoost = () => {
    boostExpiresAt = 0
    boostFactor = DEFAULT_BOOST_FACTOR
    return getBoost()
}

const bucketFor = (key: string, label?: string): Bucket => {
    const existing = buckets.get(key)
    if (existing) {
        if (label && existing.label !== label) {
            existing.label = label
        }
        return existing
    }

    const bucket: Bucket = {
        key,
        label: label ?? key,
        nextAllowedAt: 0,
        blockedUntil: 0,
        blockReason: null,
        consecutiveBlocks: 0,
        lastStatus: null,
        lastRequestAt: null,
        requestCount: 0,
    }

    buckets.set(key, bucket)
    return bucket
}

export const registerBucket = (key: string, label: string) => {
    bucketFor(key, label)
}

/** Raised when a request is refused locally because the source is cooling down. */
export class RateLimitBlockedError extends Error {
    readonly key: string
    readonly label: string
    readonly resumesAt: number
    readonly reason: string | null

    constructor(key: string, label: string, resumesAt: number, reason: string | null) {
        super(
            `${label} is paused until ${new Date(resumesAt).toLocaleTimeString()} ` +
                `after a rate-limit response (${reason ?? "blocked"}). Other sources are still tried.`
        )
        this.name = "RateLimitBlockedError"
        this.key = key
        this.label = label
        this.resumesAt = resumesAt
        this.reason = reason
    }
}

export const isRateLimitBlockedError = (error: unknown): error is RateLimitBlockedError =>
    error instanceof RateLimitBlockedError

const delay = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
    })

/**
 * Runs `task` once the source is allowed to be contacted again.
 *
 * Requests to one source are serialised and spaced by the configured gap, so a
 * batch of files cannot turn into a burst. Throws RateLimitBlockedError instead
 * of making the request while a cooldown is active.
 */
export const withRateLimit = async <T>(
    key: string,
    label: string,
    task: () => Promise<T>
): Promise<T> => {
    bucketFor(key, label)

    const run = (chains.get(key) ?? Promise.resolve()).then(async () => {
        const bucket = bucketFor(key, label)
        const now = Date.now()

        if (bucket.blockedUntil > now) {
            throw new RateLimitBlockedError(
                key,
                bucket.label,
                bucket.blockedUntil,
                bucket.blockReason
            )
        }

        const wait = bucket.nextAllowedAt - now
        if (wait > 0) {
            await delay(wait)
        }

        if (bucket.blockedUntil > Date.now()) {
            throw new RateLimitBlockedError(
                key,
                bucket.label,
                bucket.blockedUntil,
                bucket.blockReason
            )
        }

        bucket.lastRequestAt = Date.now()
        bucket.nextAllowedAt = Date.now() + getEffectiveIntervalMs(key)
        bucket.requestCount += 1

        return task()
    })

    chains.set(
        key,
        run.then(
            () => undefined,
            () => undefined
        )
    )

    return run
}

const parseRetryAfterMs = (value: string | null | undefined) => {
    if (!value) {
        return 0
    }

    const seconds = Number.parseInt(value, 10)
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, MAX_COOLDOWN_MS)
    }

    const date = Date.parse(value)
    return Number.isFinite(date) ? Math.min(Math.max(date - Date.now(), 0), MAX_COOLDOWN_MS) : 0
}

/**
 * Records what a source answered so the next request can be held back.
 *
 * A block doubles the cooldown each time it repeats without a success in
 * between, which is what stops a soft throttle from escalating into a ban.
 */
export const noteResponse = (
    key: string,
    label: string,
    input: { status: number; retryAfter?: string | null }
) => {
    const bucket = bucketFor(key, label)
    bucket.lastStatus = input.status

    if (input.status < 400) {
        bucket.consecutiveBlocks = 0
        if (bucket.blockedUntil && bucket.blockedUntil <= Date.now()) {
            bucket.blockedUntil = 0
            bucket.blockReason = null
        }
        return
    }

    if (!BLOCK_STATUSES.has(input.status)) {
        return
    }

    bucket.consecutiveBlocks = Math.min(bucket.consecutiveBlocks + 1, 6)
    const backoff = getConfiguredCooldownMs() * 2 ** (bucket.consecutiveBlocks - 1)
    const requested = parseRetryAfterMs(input.retryAfter)
    const cooldown = Math.min(Math.max(backoff, requested), MAX_COOLDOWN_MS)

    bucket.blockedUntil = Date.now() + cooldown
    bucket.blockReason = `HTTP ${input.status}`
}

export const noteBlockedByMessage = (key: string, label: string, reason: string) => {
    const bucket = bucketFor(key, label)
    bucket.consecutiveBlocks = Math.min(bucket.consecutiveBlocks + 1, 6)
    const cooldown = Math.min(
        getConfiguredCooldownMs() * 2 ** (bucket.consecutiveBlocks - 1),
        MAX_COOLDOWN_MS
    )
    bucket.blockedUntil = Date.now() + cooldown
    bucket.blockReason = reason
}

const snapshotBucket = (bucket: Bucket): RateLimitBucketSnapshot => ({
    key: bucket.key,
    label: bucket.label,
    minIntervalMs: getMinIntervalMs(bucket.key),
    effectiveIntervalMs: getEffectiveIntervalMs(bucket.key),
    nextAllowedAt: bucket.nextAllowedAt > Date.now() ? bucket.nextAllowedAt : null,
    blockedUntil: bucket.blockedUntil > Date.now() ? bucket.blockedUntil : null,
    blockReason: bucket.blockedUntil > Date.now() ? bucket.blockReason : null,
    lastStatus: bucket.lastStatus,
    lastRequestAt: bucket.lastRequestAt,
    requestCount: bucket.requestCount,
})

export const getRateLimitSnapshot = (): RateLimitSnapshot => ({
    cooldownMs: getConfiguredCooldownMs(),
    defaultIntervalMs: getDefaultIntervalMs(),
    imageIntervalMs: getImageIntervalMs(),
    boost: getBoost(),
    buckets: [...buckets.values()].map(snapshotBucket),
})

export const getBucketSnapshot = (key: string): RateLimitBucketSnapshot | null => {
    const bucket = buckets.get(key)
    return bucket ? snapshotBucket(bucket) : null
}
