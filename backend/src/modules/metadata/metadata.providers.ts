/**
 * External metadata lookups.
 *
 * Three sources are supported, tried in the order set by METADATA_PROVIDERS:
 *
 *   javdb   - English tag vocabulary that matches what is already indexed in
 *             this library, plus maker, release date, and runtime. Markup is
 *             clean `panel-block` rows. Default first choice.
 *   javbus  - direct per-code pages with cast, genres, studio, and runtime.
 *             Needs an age-verification cookie, which is sent by default.
 *   r18dev  - JSON endpoints. Sometimes fronts a Cloudflare challenge and
 *             answers 403/429; its failures are reported per provider and never
 *             block the others.
 *
 * Nothing here writes to the database or the filesystem. Each provider fails
 * independently so a dead or throttled site cannot stop the editor or a batch
 * run, and so the UI can show exactly which source said what.
 */

import { detectCode, normalizeCode } from "./metadata.codes"
import { normalizeValue as normalizeValueKey } from "./metadata.similarity"
import {
    asText,
    decodeEntities,
    normalizeWhitespace,
    stripHtml,
} from "./metadata.text"
import {
    MetadataLookupCandidate,
    MetadataLookupProviderError,
    MetadataProviderStatus,
} from "./metadata.types"

type ProviderContext = {
    timeoutMs: number
    userAgent: string
}

type ProviderResponse = {
    ok: boolean
    status: number
    url: string
    body: string
}

type ProviderDefinition = {
    id: string
    label: string
    baseUrl: string
    lookup: (
        code: string,
        context: ProviderContext
    ) => Promise<MetadataLookupCandidate | null>
}

const DEFAULT_TIMEOUT_MS = 12_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

// javbus serves an age-check page unless these cookies are present; javdb gates
// the same way. Both are overridable for users who need their own session.
const DEFAULT_JAVBUS_COOKIE = "existmag=mag; age=verified; dv=1"
const DEFAULT_JAVDB_COOKIE = "over18=1; adult=1"

const getTimeoutMs = () => {
    const configured = Number.parseInt(process.env.METADATA_TIMEOUT_MS ?? "", 10)
    return Number.isFinite(configured) && configured > 0
        ? configured
        : DEFAULT_TIMEOUT_MS
}

const getUserAgent = () => process.env.METADATA_USER_AGENT?.trim() || DEFAULT_USER_AGENT

const getJavBusCookie = () =>
    process.env.METADATA_JAVBUS_COOKIE?.trim() || DEFAULT_JAVBUS_COOKIE

const getJavDbCookie = () =>
    process.env.METADATA_JAVDB_COOKIE?.trim() || DEFAULT_JAVDB_COOKIE

const escapeRegExp = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/* ------------------------------------------------------------------ *
 * Parsing helpers
 * ------------------------------------------------------------------ */

/** Reads a <meta> tag regardless of attribute order. */
const readMeta = (html: string, key: string) => {
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
        const property = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1] ?? ""
        if (property.toLowerCase() !== key.toLowerCase()) {
            continue
        }

        const content = tag.match(/content\s*=\s*["']([^"']*)["']/i)?.[1]
        if (content) {
            return normalizeWhitespace(decodeEntities(content))
        }
    }

    return null
}

const readTitleTag = (html: string) => {
    const raw = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    return raw ? normalizeWhitespace(decodeEntities(raw)) : null
}

/**
 * javbus lays out detail rows as
 *   <p><span class="header">LABEL:</span> <a href="...">VALUE</a></p>
 * and javdb uses
 *   <div class="panel-block"><strong>LABEL:</strong><span class="value">...</span></div>
 * Both are normalised into the same shape here.
 */
const readJavBusLabels = (html: string, labels: string[]) => {
    const values: string[] = []

    for (const label of labels) {
        const block = html.match(
            new RegExp(
                `${escapeRegExp(label)}\\s*[:：]?\\s*<\\/span>([\\s\\S]{0,600}?)<\\/p>`,
                "i"
            )
        )?.[1]

        if (!block) {
            continue
        }

        const anchors = Array.from(block.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi))
            .map((anchor) => stripHtml(anchor[1]))
            .filter((value): value is string => Boolean(value))

        if (anchors.length) {
            values.push(...anchors)
            continue
        }

        const text = stripHtml(block)
        // "100分鐘" style rows keep the digits but drop the label noise.
        if (text) {
            values.push(text)
        }
    }

    return values
}

type PanelRow = {
    label: string
    text: string | null
    anchors: string[]
    /** javdb marks female cast with class="actor-female"; males are unmarked. */
    femaleAnchors: string[]
}

const readJavDbPanels = (html: string): PanelRow[] => {
    const rows: PanelRow[] = []

    for (const match of html.matchAll(
        /<div class="panel-block[^"]*">([\s\S]*?)<\/div>/gi
    )) {
        const block = match[1]
        const label = stripHtml(
            block.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i)?.[1] ?? null
        )
        if (!label) {
            continue
        }

        const anchors: string[] = []
        const femaleAnchors: string[] = []

        for (const anchor of block.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
            const text = stripHtml(anchor[2])
            if (!text) {
                continue
            }

            anchors.push(text)
            if (/actor-female|actress/i.test(anchor[1])) {
                femaleAnchors.push(text)
            }
        }

        const valueHtml = block.match(/<span class="value">([\s\S]*?)<\/span>/i)?.[1]
        const text = stripHtml(valueHtml ?? block)

        rows.push({
            label: label.replace(/:\s*$/, "").toLowerCase(),
            text,
            anchors,
            femaleAnchors,
        })
    }

    return rows
}

const panelText = (rows: PanelRow[], labels: string[]) =>
    rows.find((row) => labels.some((label) => row.label.startsWith(label)))?.text ?? null

const panelAnchors = (rows: PanelRow[], labels: string[]) =>
    rows.find((row) => labels.some((label) => row.label.startsWith(label)))?.anchors ?? []

const panelFemaleAnchors = (rows: PanelRow[], labels: string[]) =>
    rows.find((row) => labels.some((label) => row.label.startsWith(label)))
        ?.femaleAnchors ?? []

const parseYear = (value: unknown) => {
    const text = asText(value)
    const match = text?.match(/(19|20)\d{2}/)
    return match ? Number.parseInt(match[0], 10) : null
}

const parseRuntimeMinutes = (value: unknown) => {
    const text = asText(value)
    if (!text) {
        return null
    }

    const hours = text.match(/(\d+)\s*(?:h\b|hour|hours|時間)/i)
    const minutes = text.match(/(\d+)\s*(?:m\b|min|mins|minute|minutes|分鐘|分)/i)

    if (hours || minutes) {
        return (
            (hours ? Number.parseInt(hours[1], 10) * 60 : 0) +
            (minutes ? Number.parseInt(minutes[1], 10) : 0)
        )
    }

    const bare = text.match(/(\d{2,3})/)
    return bare ? Number.parseInt(bare[1], 10) : null
}

const stripSiteSuffix = (value: unknown) =>
    normalizeWhitespace(
        asText(value)
            ?.replace(/\s*[-|]\s*JavBus.*$/i, "")
            .replace(/\s*[-|]\s*JavDB.*$/i, "")
            .replace(/\s*[-|]\s*R18.*$/i, "") ?? null
    )

/** Removes a leading copy of the code so it is not repeated inside the title. */
const stripLeadingCode = (title: string | null, code: string) => {
    if (!title) {
        return null
    }

    const [prefix, digits] = normalizeCode(code).split("-")
    if (!prefix || !digits) {
        return title
    }

    const pattern = new RegExp(
        `^\\s*[\\[【(]?\\s*${escapeRegExp(prefix)}\\s*[-_ ]?\\s*${escapeRegExp(
            digits
        )}\\s*[\\]】)]?\\s*[-:.]?\\s*`,
        "i"
    )

    return normalizeWhitespace(title.replace(pattern, "")) ?? title
}

/**
 * JavDB and JavBus append the cast to the title ("... 揉みしだかれた美乳 松下紗栄子").
 * Removing a trailing name that is already captured in the cast list gives a
 * clean title without inventing anything new.
 */
const stripTrailingNames = (title: string | null, names: string[]) => {
    if (!title) {
        return null
    }

    let result = title
    for (const name of names) {
        if (!name.trim()) {
            continue
        }

        const pattern = new RegExp(`[\\s,、/]+${escapeRegExp(name)}\\s*$`, "u")
        if (pattern.test(result)) {
            result = result.replace(pattern, "").trim()
        }
    }

    return normalizeWhitespace(result)
}

const uniqueStrings = (values: unknown[]) =>
    Array.from(
        new Set(
            values
                .map((value) => normalizeWhitespace(value))
                .filter((value): value is string => Boolean(value))
        )
    )

const buildCandidate = (
    provider: { id: string; label: string },
    code: string,
    fields: {
        title?: unknown
        studio?: unknown
        actresses?: unknown[]
        tags?: unknown[]
        plot?: unknown
        year?: number | null
        runtimeMinutes?: number | null
        releaseDate?: unknown
        coverUrl?: unknown
        sourceUrl?: unknown
        language?: string | null
    }
): MetadataLookupCandidate => {
    const actresses = uniqueStrings(fields.actresses ?? [])
    const normalizedCode = normalizeCode(code)
    const title = stripTrailingNames(
        stripLeadingCode(stripSiteSuffix(fields.title), normalizedCode),
        actresses
    )

    const candidate: MetadataLookupCandidate = {
        provider: provider.id,
        providerLabel: provider.label,
        code: normalizedCode,
        title,
        studio: normalizeWhitespace(fields.studio),
        actresses,
        tags: uniqueStrings(fields.tags ?? []),
        plot: normalizeWhitespace(fields.plot),
        year: fields.year ?? parseYear(fields.releaseDate),
        runtimeMinutes: fields.runtimeMinutes ?? null,
        releaseDate: normalizeWhitespace(fields.releaseDate),
        coverUrl: normalizeWhitespace(fields.coverUrl),
        sourceUrl: normalizeWhitespace(fields.sourceUrl),
        language: fields.language ?? null,
        fieldsFound: [],
        cached: false,
    }

    const present: Array<[string, unknown]> = [
        ["title", candidate.title],
        ["studio", candidate.studio],
        ["actresses", candidate.actresses.length ? candidate.actresses : null],
        ["tags", candidate.tags.length ? candidate.tags : null],
        ["plot", candidate.plot],
        ["year", candidate.year],
        ["runtimeMinutes", candidate.runtimeMinutes],
        ["coverUrl", candidate.coverUrl],
    ]

    candidate.fieldsFound = present
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([name]) => name)

    return candidate
}

const httpGet = async (
    url: string,
    context: ProviderContext,
    extraHeaders?: Record<string, string>
): Promise<ProviderResponse> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), context.timeoutMs)

    try {
        const response = await fetch(url, {
            redirect: "follow",
            signal: controller.signal,
            headers: {
                "User-Agent": context.userAgent,
                Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9,ja;q=0.8",
                ...extraHeaders,
            },
        })

        const body = await response.text()
        if (body.length > MAX_RESPONSE_BYTES) {
            throw new Error("Response was larger than the 4 MB safety limit.")
        }

        return { ok: response.ok, status: response.status, url: response.url || url, body }
    } finally {
        clearTimeout(timer)
    }
}

/* ------------------------------------------------------------------ *
 * JavDB
 * ------------------------------------------------------------------ */

const lookupJavDb = async (
    code: string,
    context: ProviderContext
): Promise<MetadataLookupCandidate | null> => {
    const normalizedCode = normalizeCode(code)
    const searchUrl = `https://javdb.com/search?q=${encodeURIComponent(normalizedCode)}&f=all`
    const searchHeaders = { Cookie: getJavDbCookie(), Referer: "https://javdb.com/" }

    const search = await httpGet(searchUrl, context, searchHeaders)
    if (!search.ok) {
        throw new Error(`search returned HTTP ${search.status}`)
    }

    const detailPath = search.body.match(/href="(\/v\/[A-Za-z0-9]+)"/)?.[1]
    if (!detailPath) {
        return null
    }

    const detail = await httpGet(`https://javdb.com${detailPath}`, context, {
        ...searchHeaders,
        Referer: searchUrl,
    })
    if (!detail.ok) {
        throw new Error(`detail page returned HTTP ${detail.status}`)
    }

    const html = detail.body
    const rows = readJavDbPanels(html)
    const siteCode = panelText(rows, ["id", "番號", "番号"])
    const resolvedCode = normalizeCode(siteCode ?? normalizedCode)

    // A search can quietly land on a different movie. Writing that metadata onto
    // this file would be worse than reporting nothing, so refuse the mismatch.
    if (siteCode && resolvedCode !== normalizedCode) {
        throw new Error(
            `the top JavDB search result was ${resolvedCode}, not ${normalizedCode}`
        )
    }

    const title =
        stripHtml(
            html.match(
                /<strong[^>]*class="current-title"[^>]*>([\s\S]*?)<\/strong>/i
            )?.[1] ?? null
        ) ??
        stripSiteSuffix(readMeta(html, "og:title")) ??
        stripSiteSuffix(readTitleTag(html))

    if (!title) {
        return null
    }

    const actressLabels = ["actor", "actress", "演員", "演员"]
    const femaleCast = panelFemaleAnchors(rows, actressLabels)
    const allCast = panelAnchors(rows, actressLabels)

    return buildCandidate({ id: "javdb", label: "JavDB" }, resolvedCode, {
        title,
        studio:
            panelText(rows, ["maker", "studio", "片商"]) ??
            panelText(rows, ["publisher", "label", "發行", "发行"]),
        // Prefer the cast javdb explicitly marks as female; the mixed list also
        // contains male co-stars, which would pollute the actress field.
        actresses: femaleCast.length ? femaleCast : allCast,
        tags: panelAnchors(rows, ["tags", "tag", "類別", "类别", "genre"]),
        year: parseYear(panelText(rows, ["released date", "release date", "date", "日期"])),
        runtimeMinutes: parseRuntimeMinutes(
            panelText(rows, ["duration", "runtime", "時長", "时长"])
        ),
        releaseDate: panelText(rows, ["released date", "release date", "date", "日期"]),
        coverUrl:
            readMeta(html, "og:image") ??
            html.match(
                /<img[^>]*class="[^"]*video-cover[^"]*"[^>]*src="([^"]+)"/i
            )?.[1] ??
            null,
        sourceUrl: detail.url,
        language: "zh",
    })
}

/* ------------------------------------------------------------------ *
 * JavBus
 * ------------------------------------------------------------------ */

const readJavBusActresses = (html: string) => {
    const names: string[] = []

    for (const match of html.matchAll(
        /<div[^>]*class="[^"]*star-name[^"]*"[^>]*>([\s\S]*?)<\/div>/gi
    )) {
        const name = stripHtml(match[1])
        if (name) {
            names.push(name)
        }
    }

    for (const match of html.matchAll(
        /href="\/(?:star|actress)\/[^"]*"[^>]*>([^<]{2,60})<\/a>/gi
    )) {
        const name = stripHtml(match[1])
        if (name) {
            names.push(name)
        }
    }

    return names
}

const isAgeVerificationPage = (response: ProviderResponse) =>
    /driver-verify|age-verification|age_check/i.test(response.url) ||
    /年齡檢測|年龄检测|Age Verification/i.test(response.body.slice(0, 5_000))

const lookupJavBus = async (
    code: string,
    context: ProviderContext
): Promise<MetadataLookupCandidate | null> => {
    const normalizedCode = normalizeCode(code)
    const url = `https://www.javbus.com/${encodeURIComponent(normalizedCode)}`
    const response = await httpGet(url, context, {
        Cookie: getJavBusCookie(),
        Referer: "https://www.javbus.com/",
    })

    if (!response.ok) {
        if (response.status === 404) {
            return null
        }

        throw new Error(`HTTP ${response.status}`)
    }

    if (isAgeVerificationPage(response)) {
        throw new Error(
            "JavBus returned its age-verification page. Set METADATA_JAVBUS_COOKIE with cookies copied from a browser session."
        )
    }

    const html = response.body
    const heading = stripHtml(html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1] ?? null)
    const title =
        heading ?? stripSiteSuffix(readMeta(html, "og:title")) ?? stripSiteSuffix(readTitleTag(html))

    if (!title) {
        return null
    }

    const pageCode = detectCode(heading ?? "")
    if (pageCode && pageCode !== normalizedCode) {
        throw new Error(`the page returned ${pageCode}, not ${normalizedCode}`)
    }

    const genres = Array.from(
        html.matchAll(
            /<span[^>]*class="[^"]*genre[^"]*"[^>]*>[\s\S]{0,400}?<a[^>]*>([\s\S]*?)<\/a>/gi
        )
    )
        .map((match) => stripHtml(match[1]))
        .filter((value): value is string => Boolean(value))

    // The meta keywords list repeats the genres and adds the label name, so it
    // covers pages where the genre spans are missing.
    const keywordTags = (readMeta(html, "keywords") ?? "")
        .split(",")
        .map((value) => normalizeWhitespace(value))
        .filter((value): value is string => Boolean(value))
        .filter((value) => normalizeCode(value) !== normalizedCode)

    const actresses = readJavBusActresses(html)
    const actressKeys = new Set(actresses.map((name) => normalizeValueKey(name)))

    const tags = [...genres, ...keywordTags].filter(
        // javbus lists the cast again as a genre; keep it out of the tag list.
        (value) => !actressKeys.has(normalizeValueKey(value))
    )

    const dates = readJavBusLabels(html, ["發行日期", "発売日", "配信開始日", "Release"])
    const runtimes = readJavBusLabels(html, ["長度", "长度", "収録時間", "時間", "Runtime"])
    const studios = readJavBusLabels(html, ["製作商", "發行商", "出版社", "Studio", "Maker"])

    // Fallback for the runtime: the description reads "【長度】120分鐘".
    const descriptionRuntime = (
        readMeta(html, "description") ?? ""
    ).match(/(?:長度|长度|収録時間)[】\]:：\s]*([0-9]+)/)?.[1]

    return buildCandidate({ id: "javbus", label: "JavBus" }, normalizedCode, {
        title,
        studio: studios[0] ?? null,
        actresses,
        tags,
        year: parseYear(dates[0] ?? null),
        runtimeMinutes:
            parseRuntimeMinutes(runtimes[0] ?? null) ??
            parseRuntimeMinutes(descriptionRuntime),
        releaseDate: dates[0] ?? null,
        coverUrl:
            readMeta(html, "og:image") ??
            html.match(
                /class="[^"]*bigImage[^"]*"[^>]*>[\s\S]{0,400}?<img[^>]*src="([^"]+)"/i
            )?.[1] ??
            null,
        sourceUrl: response.url,
        language: "zh",
    })
}

/* ------------------------------------------------------------------ *
 * r18.dev (JSON)
 * ------------------------------------------------------------------ */

const R18_DETAIL_PATHS = [
    "https://r18.dev/videos/vod/movies/detail/-/combined=%s/json",
    "https://r18.dev/videos/vod/movies/detail/-/id=%s/json",
    "https://r18.dev/videos/vod/movies/detail/-/dvd_id=%s/json",
]

type R18Payload = {
    title?: unknown
    title_en?: unknown
    dvd_id?: unknown
    release_date?: unknown
    runtime_mins?: unknown
    runtime?: unknown
    maker?: unknown
    label?: unknown
    image_url?: unknown
    jacket_full_url?: unknown
    description?: unknown
    genres?: unknown
    actresses?: unknown
    actress?: unknown
}

const readEntryName = (entry: unknown, keys: string[]) => {
    if (typeof entry === "string") {
        return entry
    }

    if (!entry || typeof entry !== "object") {
        return null
    }

    const record = entry as Record<string, unknown>
    for (const key of keys) {
        const value = asText(record[key])
        if (value?.trim()) {
            return value.trim()
        }
    }

    return null
}

const lookupR18Dev = async (
    code: string,
    context: ProviderContext
): Promise<MetadataLookupCandidate | null> => {
    const normalizedCode = normalizeCode(code)
    // r18.dev keys off the compact content id, so try both shapes.
    const variants = Array.from(
        new Set([normalizedCode.replace("-", ""), normalizedCode.toLowerCase()])
    )
    let lastError: string | null = null

    for (const path of R18_DETAIL_PATHS) {
        for (const variant of variants) {
            const url = path.replace("%s", encodeURIComponent(variant))
            let response: ProviderResponse

            try {
                response = await httpGet(url, context, {
                    Accept: "application/json",
                    Referer: "https://r18.dev/",
                })
            } catch (error) {
                lastError = error instanceof Error ? error.message : "request failed"
                continue
            }

            if (!response.ok) {
                lastError =
                    response.status === 403
                        ? "r18.dev refused the request (HTTP 403, bot protection)"
                        : response.status === 429
                          ? "r18.dev rate limited the request (HTTP 429)"
                          : `HTTP ${response.status}`
                continue
            }

            let payload: R18Payload
            try {
                payload = JSON.parse(response.body) as R18Payload
            } catch {
                lastError = "r18.dev returned something other than JSON"
                continue
            }

            const title = asText(payload.title_en) ?? asText(payload.title)
            const siteCode = asText(payload.dvd_id)
            if (!title && !siteCode) {
                lastError = "no matching item"
                continue
            }

            const genreEntries = Array.isArray(payload.genres) ? payload.genres : []
            const actressEntries = Array.isArray(payload.actresses)
                ? payload.actresses
                : Array.isArray(payload.actress)
                  ? payload.actress
                  : []

            return buildCandidate(
                { id: "r18dev", label: "r18.dev" },
                siteCode ?? normalizedCode,
                {
                    title,
                    studio: asText(payload.maker) ?? asText(payload.label),
                    // romaji is preferred so fetched names can merge with the
                    // romanised names already stored in this library.
                    actresses: actressEntries
                        .map((entry) => readEntryName(entry, ["romaji", "name"]))
                        .filter((value): value is string => Boolean(value)),
                    tags: genreEntries
                        .map((entry) => readEntryName(entry, ["name"]))
                        .filter((value): value is string => Boolean(value)),
                    plot: asText(payload.description),
                    year: parseYear(payload.release_date),
                    runtimeMinutes: parseRuntimeMinutes(
                        payload.runtime_mins ?? payload.runtime
                    ),
                    releaseDate: asText(payload.release_date),
                    coverUrl:
                        asText(payload.jacket_full_url) ?? asText(payload.image_url),
                    sourceUrl: response.url,
                    language: payload.title_en ? "en" : "ja",
                }
            )
        }
    }

    if (lastError && lastError !== "no matching item") {
        throw new Error(lastError)
    }

    return null
}

/* ------------------------------------------------------------------ *
 * Registry
 * ------------------------------------------------------------------ */

const PROVIDERS: ProviderDefinition[] = [
    {
        id: "r18dev",
        label: "r18.dev",
        baseUrl: "https://r18.dev",
        lookup: lookupR18Dev,
    },
    {
        id: "javdb",
        label: "JavDB",
        baseUrl: "https://javdb.com",
        lookup: lookupJavDb,
    },
    {
        id: "javbus",
        label: "JavBus",
        baseUrl: "https://www.javbus.com",
        lookup: lookupJavBus,
    },
]

const DEFAULT_PROVIDER_ORDER = PROVIDERS.map((provider) => provider.id)

const getConfiguredProviderIds = () => {
    const configured = process.env.METADATA_PROVIDERS?.trim()
    if (!configured) {
        return DEFAULT_PROVIDER_ORDER
    }

    const known = new Set(DEFAULT_PROVIDER_ORDER)
    const selected = configured
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .filter((id) => known.has(id))

    return selected.length ? selected : DEFAULT_PROVIDER_ORDER
}

export const getProviderStatuses = (): MetadataProviderStatus[] => {
    const enabled = new Set(getConfiguredProviderIds())

    return PROVIDERS.map((provider) => ({
        id: provider.id,
        label: provider.label,
        enabled: enabled.has(provider.id),
        baseUrl: provider.baseUrl,
    }))
}

export type ProviderLookupOutcome = {
    candidates: MetadataLookupCandidate[]
    errors: MetadataLookupProviderError[]
}

/**
 * Queries every enabled provider for one code, in parallel. A provider that
 * returns nothing contributes no candidate; a provider that throws contributes
 * an error entry and the other providers still run.
 */
export const lookupMetadataByCode = async (
    code: string,
    options?: {
        providers?: string[]
        onCandidate?: (candidate: MetadataLookupCandidate) => void
    }
): Promise<ProviderLookupOutcome> => {
    const normalizedCode = normalizeCode(code)
    const configuredOrder = getConfiguredProviderIds()
    const requested = options?.providers?.map((id) => id.toLowerCase())

    const enabled = PROVIDERS.filter((provider) =>
        requested?.length
            ? requested.includes(provider.id)
            : configuredOrder.includes(provider.id)
    )

    const context: ProviderContext = {
        timeoutMs: getTimeoutMs(),
        userAgent: getUserAgent(),
    }

    const candidates: MetadataLookupCandidate[] = []
    const errors: MetadataLookupProviderError[] = []

    await Promise.all(
        enabled.map(async (provider) => {
            try {
                const candidate = await provider.lookup(normalizedCode, context)
                if (candidate) {
                    candidates.push(candidate)
                    options?.onCandidate?.(candidate)
                }
            } catch (error) {
                const message =
                    error instanceof Error
                        ? error.name === "AbortError"
                            ? `timed out after ${context.timeoutMs} ms`
                            : error.message
                        : "unknown provider error"

                errors.push({
                    provider: provider.id,
                    providerLabel: provider.label,
                    message,
                })
            }
        })
    )

    // Configured order decides which source the batch flow prefers.
    candidates.sort(
        (left, right) =>
            configuredOrder.indexOf(left.provider) - configuredOrder.indexOf(right.provider)
    )
    errors.sort(
        (left, right) =>
            configuredOrder.indexOf(left.provider) - configuredOrder.indexOf(right.provider)
    )

    return { candidates, errors }
}
