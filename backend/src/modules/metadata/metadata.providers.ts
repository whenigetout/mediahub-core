/**
 * External metadata lookups.
 *
 * Four sources are supported, tried in the order set by METADATA_PROVIDERS:
 *
 *   r18dev  - JSON endpoints, and the only source that reliably has English
 *             titles and romanised cast names. Two URL shapes at most.
 *   javdb   - English tag vocabulary, maker, release date, runtime. Needs a
 *             search plus a detail page, and it is the quickest site to ban an
 *             IP, so its request gap is the widest.
 *   javbus  - direct per-code pages with cast, genres, studio, and runtime.
 *             Needs an age-verification cookie, which is sent by default.
 *   jav321  - DMM mirror: one search POST returns the detail page, with cast,
 *             genres, maker, runtime, release date, and a cover image.
 *
 * Every outbound request is paced by metadata.ratelimit.ts: one request per
 * source at a time, a configurable gap, and an automatic cooldown when a source
 * answers 403/429. A source that is cooling down is skipped entirely and the
 * others still run, so a throttled site degrades the result instead of stopping
 * it - and, more importantly, instead of being hammered until the IP is banned.
 *
 * Nothing here writes to the database or the filesystem.
 */

import { detectCode, normalizeCode } from "./metadata.codes"
import {
    getBucketSnapshot,
    getEffectiveIntervalMs,
    getMinIntervalMs,
    getRateLimitSnapshot,
    isRateLimitBlockedError,
    noteBlockedByMessage,
    noteResponse,
    RateLimitBlockedError,
    withRateLimit,
} from "./metadata.ratelimit"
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
    providerId: string
    providerLabel: string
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
    /** Network requests one successful lookup costs, used for time estimates. */
    callsPerLookup: number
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

/** ECONNRESET/ECONNREFUSED/EACCES from these hosts usually means "go away". */
const isLikelyNetworkBlock = (error: unknown) => {
    const code = (error as { cause?: { code?: string } })?.cause?.code
    return code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EACCES"
}

/**
 * The single place every metadata request leaves through.
 *
 * The rate limiter waits for this source's turn, so requests to one site are
 * serialised and spaced. A 403/429/5xx (or a reset connection) is recorded so
 * the next attempt is held back, and the caller still gets a normal
 * ProviderResponse for a plain HTTP error status.
 */
const requestWithRateLimit = (
    url: string,
    context: ProviderContext,
    init: { method: "GET" | "POST"; body?: string; headers?: Record<string, string> }
): Promise<ProviderResponse> =>
    withRateLimit(context.providerId, context.providerLabel, async () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), context.timeoutMs)

        try {
            const response = await fetch(url, {
                method: init.method,
                body: init.body,
                redirect: "follow",
                signal: controller.signal,
                headers: {
                    "User-Agent": context.userAgent,
                    Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9,ja;q=0.8",
                    ...init.headers,
                },
            })

            noteResponse(context.providerId, context.providerLabel, {
                status: response.status,
                retryAfter: response.headers.get("retry-after"),
            })

            const body = await response.text()
            if (body.length > MAX_RESPONSE_BYTES) {
                throw new Error("Response was larger than the 4 MB safety limit.")
            }

            return {
                ok: response.ok,
                status: response.status,
                url: response.url || url,
                body,
            }
        } catch (error) {
            // A Cloudflare-style block sometimes arrives as a reset connection
            // rather than a status code. Pause the source and say so plainly,
            // because that is the shape an IP ban takes.
            if (!isRateLimitBlockedError(error) && isLikelyNetworkBlock(error)) {
                const code = (error as { cause?: { code?: string } }).cause?.code ?? "reset"
                noteBlockedByMessage(
                    context.providerId,
                    context.providerLabel,
                    `connection refused or reset (${code})`
                )

                const bucket = getBucketSnapshot(context.providerId)
                if (bucket?.blockedUntil) {
                    throw new RateLimitBlockedError(
                        context.providerId,
                        context.providerLabel,
                        bucket.blockedUntil,
                        bucket.blockReason
                    )
                }
            }

            throw error
        } finally {
            clearTimeout(timer)
        }
    })

const httpGet = (
    url: string,
    context: ProviderContext,
    extraHeaders?: Record<string, string>
): Promise<ProviderResponse> =>
    requestWithRateLimit(url, context, { method: "GET", headers: extraHeaders })

const httpPost = (
    url: string,
    form: string,
    context: ProviderContext,
    extraHeaders?: Record<string, string>
): Promise<ProviderResponse> =>
    requestWithRateLimit(url, context, {
        method: "POST",
        body: form,
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...extraHeaders },
    })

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
 * Jav321 (DMM mirror)
 * ------------------------------------------------------------------ */

const JAV321_SEARCH_URL = "https://en.jav321.com/search"

/**
 * DMM image URLs arrive as `http://pics.dmm.co.jp//digital/...`. Serve them
 * over https, with a single slash, so the artwork downloader accepts them.
 */
const normalizeDmmImageUrl = (value: string | null | undefined) => {
    if (!value) {
        return null
    }

    const cleaned = value
        .trim()
        .replace(/^http:\/\//i, "https://")
        .replace(/^(https?:\/\/[^/]+)\/+/, "$1/")

    return cleaned || null
}

type Jav321Row = {
    label: string
    text: string | null
    anchors: string[]
}

/** Reads the `Label: value` block out of a jav321 detail page. */
const readJav321Rows = (html: string): Jav321Row[] => {
    const block = html.match(
        /<div[^>]*class="[^"]*col-md-9[^"]*"[^>]*>([\s\S]*?)<\/div>/i
    )?.[1]

    if (!block) {
        return []
    }

    return [
        ...block.matchAll(/<b[^>]*>([^<]{1,40})<\/b>([\s\S]*?)(?=<b[^>]*>|$)/gi),
    ].map((match) => ({
        label: (stripHtml(match[1]) ?? "").toLowerCase(),
        text: (stripHtml(match[2]) ?? "").replace(/^[\s:：]+/, "").trim() || null,
        anchors: [...match[2].matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi)]
            .map((entry) => stripHtml(entry[1]))
            .filter((value): value is string => Boolean(value)),
    }))
}

const readJav321Plot = (html: string) =>
    stripHtml(
        html.match(
            /<\/iframe>[\s\S]{0,200}?<div[^>]*class="[^"]*col-md-12[^"]*"[^>]*>([\s\S]{20,2000}?)<\/div>/i
        )?.[1] ?? null
    )

/**
 * Parses a jav321 detail page.
 *
 * Split out from the request so the markup handling is a pure function: the
 * page shape is the only thing that can silently rot, and this is what proves
 * it still reads the fields it claims to.
 */
export const parseJav321Detail = (
    html: string,
    options: { code: string; sourceUrl: string }
): MetadataLookupCandidate | null => {
    const normalizedCode = normalizeCode(options.code)
    const headingHtml = html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1]

    if (!headingHtml || !/panel-heading/i.test(html)) {
        // The search answered with "not found" instead of a detail page.
        return null
    }

    const title = stripHtml(headingHtml.replace(/<small[\s\S]*?<\/small>/i, ""))
    if (!title) {
        return null
    }

    const small = stripHtml(
        headingHtml.match(/<small[^>]*>([\s\S]*?)<\/small>/i)?.[1] ?? null
    )
    const pageCode = small ? detectCode(small) : null

    // A search can quietly land on a different movie; refuse the mismatch
    // rather than writing the wrong metadata onto this file.
    if (pageCode && normalizeCode(pageCode) !== normalizedCode) {
        throw new Error(
            `the top jav321 result was ${normalizeCode(pageCode)}, not ${normalizedCode}`
        )
    }

    const rows = readJav321Rows(html)
    const pick = (...labels: string[]) =>
        rows.find((row) => labels.includes(row.label)) ?? null

    const stars = pick("stars", "star", "actress", "actresses", "出演者")
    const studio = pick("studio", "maker", "label", "メーカー")
    const genres = pick("genre", "genres", "tag", "tags", "ジャンル")
    const release = pick("release date", "released date", "date", "配信開始日")
    const runtime = pick("play time", "runtime", "length", "収録時間")

    return buildCandidate({ id: "jav321", label: "Jav321" }, normalizedCode, {
        title,
        studio: studio?.anchors[0] ?? studio?.text ?? null,
        actresses: stars?.anchors ?? [],
        tags: genres?.anchors ?? [],
        plot: readJav321Plot(html),
        year: parseYear(release?.text ?? null),
        runtimeMinutes: parseRuntimeMinutes(runtime?.text ?? null),
        releaseDate: release?.text ?? null,
        coverUrl: normalizeDmmImageUrl(
            html.match(/poster="([^"]+)"/i)?.[1] ??
                html.match(
                    /<div[^>]*class="[^"]*col-md-3[^"]*"[^>]*>[\s\S]{0,200}?<img[^>]*src="([^"]+)"/i
                )?.[1] ??
                null
        ),
        sourceUrl: options.sourceUrl,
        language: "ja",
    })
}

/**
 * One POST returns the detail page itself (the search redirects to /video/...),
 * so a lookup costs a single request - the cheapest of the four sources.
 */
const lookupJav321 = async (
    code: string,
    context: ProviderContext
): Promise<MetadataLookupCandidate | null> => {
    const normalizedCode = normalizeCode(code)
    const response = await httpPost(
        JAV321_SEARCH_URL,
        `sn=${encodeURIComponent(normalizedCode)}`,
        context,
        { Referer: "https://en.jav321.com/" }
    )

    if (!response.ok) {
        if (response.status === 404) {
            return null
        }

        throw new Error(`HTTP ${response.status}`)
    }

    return parseJav321Detail(response.body, {
        code: normalizedCode,
        sourceUrl: response.url,
    })
}

/* ------------------------------------------------------------------ *
 * r18.dev (JSON)
 * ------------------------------------------------------------------ */

/**
 * Only the dvd_id shape resolves for the codes this app deals with; the
 * combined/id shapes answer 404 for the same titles. Dropping them takes a
 * lookup from up to six requests down to one in the normal case, which matters
 * now that every request is paced.
 */
const R18_DETAIL_PATHS = ["https://r18.dev/videos/vod/movies/detail/-/dvd_id=%s/json"]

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
                if (response.status === 404) {
                    // Not in the r18.dev catalog at all: not an error.
                    lastError = "no matching item"
                    continue
                }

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
        callsPerLookup: 1,
        lookup: lookupR18Dev,
    },
    {
        id: "javdb",
        label: "JavDB",
        baseUrl: "https://javdb.com",
        callsPerLookup: 2,
        lookup: lookupJavDb,
    },
    {
        id: "javbus",
        label: "JavBus",
        baseUrl: "https://www.javbus.com",
        callsPerLookup: 1,
        lookup: lookupJavBus,
    },
    {
        id: "jav321",
        label: "Jav321",
        baseUrl: "https://en.jav321.com",
        callsPerLookup: 1,
        lookup: lookupJav321,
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

    return PROVIDERS.map((provider) => {
        const bucket = getBucketSnapshot(provider.id)

        return {
            id: provider.id,
            label: provider.label,
            enabled: enabled.has(provider.id),
            baseUrl: provider.baseUrl,
            callsPerLookup: provider.callsPerLookup,
            // Before the first request there is no bucket yet, so fall back to
            // the configured pace rather than reporting "unknown".
            minIntervalMs: bucket?.minIntervalMs ?? getMinIntervalMs(provider.id),
            effectiveIntervalMs:
                bucket?.effectiveIntervalMs ?? getEffectiveIntervalMs(provider.id),
            coolingDownUntil: bucket?.blockedUntil ?? null,
            blockReason: bucket?.blockReason ?? null,
            lastStatus: bucket?.lastStatus ?? null,
            requestCount: bucket?.requestCount ?? 0,
        }
    })
}

export type MetadataRateLimitOverview = {
    providers: MetadataProviderStatus[]
    enabledProviderCount: number
    /** Worst case for one code: every enabled source is asked, in order. */
    perCodeMsWorst: number
    /** Best case: the first enabled source answers. */
    perCodeMsBest: number
    /** True when batch runs stop at the first source that has what is needed. */
    sequentialBatch: boolean
} & ReturnType<typeof getRateLimitSnapshot>

/**
 * Everything the UI needs to explain pace and estimate a wait: the limiter's
 * live state plus the provider list.
 */
export const getMetadataRateLimitOverview = (): MetadataRateLimitOverview => {
    const snapshot = getRateLimitSnapshot()
    const providers = getProviderStatuses()
    const batchAllSources = process.env.METADATA_BATCH_ALL_SOURCES === "1"

    const usable = providers.filter(
        (provider) => provider.enabled && !provider.coolingDownUntil
    )

    const perProviderMs = (provider: MetadataProviderStatus) =>
        (provider.effectiveIntervalMs ?? snapshot.defaultIntervalMs) *
        Math.max(provider.callsPerLookup ?? 1, 1)

    // The estimate assumes this batch never asks fast mode to skip a cooldown,
    // and that a cooling-down source comes back; both are what the UI promises.
    const measured = usable.length ? usable : providers.filter((p) => p.enabled)

    return {
        ...snapshot,
        providers,
        enabledProviderCount: providers.filter((provider) => provider.enabled).length,
        perCodeMsWorst: measured.reduce((total, provider) => total + perProviderMs(provider), 0),
        perCodeMsBest: measured.length
            ? Math.min(...measured.map(perProviderMs))
            : 0,
        sequentialBatch: !batchAllSources,
    }
}

export type ProviderLookupOutcome = {
    candidates: MetadataLookupCandidate[]
    errors: MetadataLookupProviderError[]
}

/**
 * Looks one code up across the configured sources.
 *
 * Without `stopWhen` every enabled source is asked in parallel - that is the
 * manual lookup in the editor, where the point is to compare the sources side
 * by side. A provider that returns nothing contributes no candidate; a provider
 * that throws contributes an error entry and the others still run.
 *
 * Batch runs pass `stopWhen` instead, which asks the sources one at a time and
 * stops at the first that already has what is needed. That is both faster and
 * the single most effective way to stay under a site's radar.
 */
export const lookupMetadataByCode = async (
    code: string,
    options?: {
        providers?: string[]
        onCandidate?: (candidate: MetadataLookupCandidate) => void
        /** Batch mode: stop once a candidate satisfies this. */
        stopWhen?: (candidate: MetadataLookupCandidate) => boolean
        /**
         * Batch mode: try these source ids first. Only reorders the enabled
         * sources, so it can never re-enable one the user turned off.
         */
        preferredOrder?: string[]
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

    const candidates: MetadataLookupCandidate[] = []
    const errors: MetadataLookupProviderError[] = []

    const contextFor = (provider: ProviderDefinition): ProviderContext => ({
        providerId: provider.id,
        providerLabel: provider.label,
        timeoutMs: getTimeoutMs(),
        userAgent: getUserAgent(),
    })

    const toError = (
        provider: ProviderDefinition,
        error: unknown,
        context: ProviderContext
    ): MetadataLookupProviderError => {
        if (isRateLimitBlockedError(error)) {
            return {
                provider: provider.id,
                providerLabel: provider.label,
                message: error.message,
                kind: "rate-limited",
                resumesAt: error.resumesAt,
            }
        }

        const message =
            error instanceof Error
                ? error.name === "AbortError"
                    ? `timed out after ${context.timeoutMs} ms`
                    : error.message
                : "unknown provider error"

        return {
            provider: provider.id,
            providerLabel: provider.label,
            message,
            kind: "error",
            resumesAt: getBucketSnapshot(provider.id)?.blockedUntil ?? null,
        }
    }

    const queryOne = async (provider: ProviderDefinition) => {
        const context = contextFor(provider)

        try {
            const candidate = await provider.lookup(normalizedCode, context)
            if (candidate) {
                candidates.push(candidate)
                options?.onCandidate?.(candidate)
            }

            return candidate
        } catch (error) {
            errors.push(toError(provider, error, context))
            return null
        }
    }

    if (options?.stopWhen) {
        const rank = new Map(
            (options.preferredOrder ?? []).map((id, index) => [id.toLowerCase(), index])
        )
        const ordered = rank.size
            ? [...enabled].sort(
                  (left, right) =>
                      (rank.get(left.id) ?? 99) - (rank.get(right.id) ?? 99)
              )
            : enabled

        for (const provider of ordered) {
            const candidate = await queryOne(provider)
            if (candidate && options.stopWhen(candidate)) {
                break
            }
        }
    } else {
        await Promise.all(
            enabled.map(async (provider) => {
                await queryOne(provider)
            })
        )
    }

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
