import { FastifyInstance } from "fastify"
import { randomUUID } from "crypto"
import {
    CreateSearchPresetInput,
    EnrichedMetadata,
    LibraryItem,
    LibrarySearchParams,
    LibrarySearchResult,
    LibrarySuggestion,
    ScanCandidate,
    SearchPreset,
} from "./library.types"

type LibraryRootRow = {
    id: string
    path: string
}

type LibraryItemRow = {
    id: string
    video_path: string
    root_path: string
    relative_path: string
    filename: string
    title: string | null
    code: string | null
    studio: string | null
    actresses: string
    tags: string
    plot: string | null
    year: number | null
    runtime_minutes: number | null
    thumbnail_path: string | null
    nfo_path: string | null
    metadata_status: string
    is_available: number
    file_size: number | null
    modified_at: number | null
    last_scanned_at: string
}

type SearchPresetRow = {
    id: string
    name: string
    params_json: string
    created_at: string
    updated_at: string
}

const normalizeSearchText = (value: string) =>
    value
        .trim()
        .toLowerCase()
        .replace(/[-_/]+/g, " ")
        .replace(/\s+/g, " ")

const splitSearchTerms = (value?: string) =>
    value
        ? normalizeSearchText(value)
              .split(/\s+/)
              .filter(Boolean)
        : []

const parseJsonArray = (value: string): string[] => {
    try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string")
            : []
    } catch {
        return []
    }
}

const mapLibraryItem = (row: LibraryItemRow): LibraryItem => ({
    id: row.id,
    videoPath: row.video_path,
    rootPath: row.root_path,
    relativePath: row.relative_path,
    filename: row.filename,
    title: row.title,
    code: row.code,
    studio: row.studio,
    actresses: parseJsonArray(row.actresses),
    tags: parseJsonArray(row.tags),
    plot: row.plot,
    year: row.year,
    runtimeMinutes: row.runtime_minutes,
    thumbnailPath: row.thumbnail_path,
    nfoPath: row.nfo_path,
    metadataStatus: row.metadata_status,
    isAvailable: Boolean(row.is_available),
    fileSize: row.file_size,
    modifiedAt: row.modified_at,
    lastScannedAt: row.last_scanned_at,
})

const joinSearchText = ({
    filename,
    title,
    code,
    studio,
    actresses,
    tags,
    plot,
}: {
    filename: string
    title: string | null
    code: string | null
    studio: string | null
    actresses: string[]
    tags: string[]
    plot: string | null
}) => {
    return [
        filename,
        title,
        code,
        studio,
        actresses.join(" "),
        tags.join(" "),
        plot,
    ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
}

export const getConfiguredRoots = (fastify: FastifyInstance): string[] => {
    const rows = fastify.db
        .prepare(
            `
            SELECT path
            FROM library_root
            ORDER BY path ASC
            `
        )
        .all() as LibraryRootRow[]

    return rows.map((row) => row.path)
}

export const ensureRootFolder = (
    fastify: FastifyInstance,
    rootPath: string
) => {
    const existingRoot = fastify.db
        .prepare(
            `
            SELECT id
            FROM library_root
            WHERE path = ?
            `
        )
        .get(rootPath) as LibraryRootRow | undefined

    const rootId = existingRoot?.id ?? randomUUID()

    fastify.db
        .prepare(
            `
            INSERT INTO library_root (id, path, created_at, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(path) DO UPDATE SET
                updated_at = CURRENT_TIMESTAMP
            `
        )
        .run(rootId, rootPath)

    return rootId
}

export const markRootUnavailable = (
    fastify: FastifyInstance,
    rootPath: string
) => {
    fastify.db
        .prepare(
            `
            UPDATE library_item
            SET is_available = 0, updated_at = CURRENT_TIMESTAMP
            WHERE root_path = ?
            `
        )
        .run(rootPath)
}

export const upsertScanCandidate = (
    fastify: FastifyInstance,
    rootId: string,
    candidate: ScanCandidate
) => {
    const actresses = [
        ...(candidate.parsedNfo?.actresses ?? []),
        ...(candidate.enrichedMetadata?.actresses ?? []),
    ]
    const tags = [
        ...(candidate.parsedNfo?.tags ?? []),
        ...(candidate.enrichedMetadata?.tags ?? []),
    ]

    const uniqueActresses = Array.from(new Set(actresses.filter(Boolean)))
    const uniqueTags = Array.from(new Set(tags.filter(Boolean)))
    let code =
        candidate.parsedNfo?.code ??
        candidate.enrichedMetadata?.code ??
        null
    let title =
        candidate.parsedNfo?.title ??
        candidate.enrichedMetadata?.title ??
        null
    let studio =
        candidate.parsedNfo?.studio ??
        candidate.enrichedMetadata?.studio ??
        null
    let runtimeMinutes =
        candidate.parsedNfo?.runtimeMinutes ??
        candidate.enrichedMetadata?.runtimeMinutes ??
        null
    let year =
        candidate.parsedNfo?.year ??
        candidate.enrichedMetadata?.year ??
        null
    let plot = candidate.parsedNfo?.plot ?? null
    let finalActresses = uniqueActresses
    let finalTags = uniqueTags

    const existingItem = fastify.db
        .prepare(
            `
            SELECT
                id,
                is_manually_edited,
                edited_fields,
                title,
                code,
                studio,
                actresses,
                tags,
                plot,
                year,
                runtime_minutes
            FROM library_item
            WHERE video_path = ?
            `
        )
        .get(candidate.videoPath) as
        | {
              id: string
              is_manually_edited: number
              edited_fields: string
              title: string | null
              code: string | null
              studio: string | null
              actresses: string
              tags: string
              plot: string | null
              year: number | null
              runtime_minutes: number | null
          }
        | undefined

    /**
     * Fields the user edited by hand win over anything a scan re-reads from the
     * NFO or the legacy code tables. Without this, editing metadata would be
     * pointless: the next scan of the same folder would silently undo it.
     */
    if (existingItem?.is_manually_edited) {
        const ownedFields = new Set(parseJsonArray(existingItem.edited_fields))
        const manualActresses = parseJsonArray(existingItem.actresses)
        const manualTags = parseJsonArray(existingItem.tags)

        if (ownedFields.has("title")) title = existingItem.title
        if (ownedFields.has("code")) code = existingItem.code
        if (ownedFields.has("studio")) studio = existingItem.studio
        if (ownedFields.has("plot")) plot = existingItem.plot
        if (ownedFields.has("year")) year = existingItem.year
        if (ownedFields.has("runtimeMinutes")) runtimeMinutes = existingItem.runtime_minutes
        if (ownedFields.has("actresses")) finalActresses = manualActresses
        if (ownedFields.has("tags")) finalTags = manualTags
    }

    const metadataStatus = title || code ? "partial" : "missing"
    const searchText = joinSearchText({
        filename: candidate.filename,
        title,
        code,
        studio,
        actresses: finalActresses,
        tags: finalTags,
        plot,
    })

    const itemId = existingItem?.id ?? randomUUID()

    fastify.db
        .prepare(
            `
            INSERT INTO library_item (
                id,
                media_file_id,
                library_root_id,
                root_path,
                relative_path,
                video_path,
                filename,
                title,
                code,
                studio,
                actresses,
                actress_text,
                tags,
                tag_text,
                plot,
                year,
                runtime_minutes,
                thumbnail_path,
                nfo_path,
                metadata_status,
                search_text,
                is_available,
                file_size,
                modified_at,
                last_scanned_at,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(video_path) DO UPDATE SET
                media_file_id = excluded.media_file_id,
                library_root_id = excluded.library_root_id,
                root_path = excluded.root_path,
                relative_path = excluded.relative_path,
                video_path = excluded.video_path,
                filename = excluded.filename,
                title = excluded.title,
                code = excluded.code,
                studio = excluded.studio,
                actresses = excluded.actresses,
                actress_text = excluded.actress_text,
                tags = excluded.tags,
                tag_text = excluded.tag_text,
                plot = excluded.plot,
                year = excluded.year,
                runtime_minutes = excluded.runtime_minutes,
                thumbnail_path = excluded.thumbnail_path,
                nfo_path = excluded.nfo_path,
                metadata_status = excluded.metadata_status,
                search_text = excluded.search_text,
                is_available = 1,
                file_size = excluded.file_size,
                modified_at = excluded.modified_at,
                last_scanned_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            `
        )
        .run(
            itemId,
            itemId,
            rootId,
            candidate.rootPath,
            candidate.relativePath,
            candidate.videoPath,
            candidate.filename,
            title,
            code,
            studio,
            JSON.stringify(finalActresses),
            finalActresses.join(" ").toLowerCase(),
            JSON.stringify(finalTags),
            finalTags.join(" ").toLowerCase(),
            plot,
            year,
            runtimeMinutes,
            candidate.thumbnailPath,
            candidate.nfoPath,
            metadataStatus,
            searchText,
            candidate.fileSize,
            candidate.modifiedAt
        )
}

export const getLibraryItemById = (
    fastify: FastifyInstance,
    id: string
) => {
    const row = fastify.db
        .prepare(
            `
            SELECT
                id,
                video_path,
                root_path,
                relative_path,
                filename,
                title,
                code,
                studio,
                actresses,
                tags,
                plot,
                year,
                runtime_minutes,
                thumbnail_path,
                nfo_path,
                metadata_status,
                is_available,
                file_size,
                modified_at,
                last_scanned_at
            FROM library_item
            WHERE id = ?
            `
        )
        .get(id) as LibraryItemRow | undefined

    return row ? mapLibraryItem(row) : null
}

export const listConfiguredRoots = (fastify: FastifyInstance) => {
    const rows = fastify.db
        .prepare(
            `
            SELECT id, path
            FROM library_root
            ORDER BY path ASC
            `
        )
        .all() as LibraryRootRow[]

    return rows
}

export const deleteConfiguredRoot = (
    fastify: FastifyInstance,
    rootId: string
) => {
    fastify.db
        .prepare(
            `
            DELETE FROM library_root
            WHERE id = ?
            `
        )
        .run(rootId)

    fastify.db
        .prepare(
            `
            UPDATE library_item
            SET is_available = 0, updated_at = CURRENT_TIMESTAMP
            WHERE library_root_id = ?
            `
        )
        .run(rootId)
}

export const getLibraryStats = (fastify: FastifyInstance) => {
    const row = fastify.db
        .prepare(
            `
            SELECT
                COUNT(*) AS totalItems,
                SUM(CASE WHEN is_available = 1 THEN 1 ELSE 0 END) AS availableItems,
                SUM(
                    CASE
                        WHEN metadata_status = 'missing' AND is_excluded = 0 THEN 1
                        ELSE 0
                    END
                ) AS missingMetadataItems,
                SUM(CASE WHEN is_excluded = 1 THEN 1 ELSE 0 END) AS excludedItems
            FROM library_item
            `
        )
        .get() as {
        totalItems: number | null
        availableItems: number | null
        missingMetadataItems: number | null
        excludedItems: number | null
    }

    return {
        totalItems: row.totalItems ?? 0,
        availableItems: row.availableItems ?? 0,
        missingMetadataItems: row.missingMetadataItems ?? 0,
        excludedItems: row.excludedItems ?? 0,
    }
}

export const getUnavailableCount = (
    fastify: FastifyInstance,
    roots: string[]
) => {
    if (!roots.length) {
        return 0
    }

    const predicates = roots.map(() => "root_path = ?").join(" OR ")
    const row = fastify.db
        .prepare(
            `
            SELECT COUNT(*) AS count
            FROM library_item
            WHERE is_available = 0
              AND (${predicates})
            `
        )
        .get(...roots) as { count: number }

    return row.count
}

export const searchLibrary = (
    fastify: FastifyInstance,
    params: LibrarySearchParams
): LibrarySearchResult => {
    const limit = params.all ? -1 : Math.min(Math.max(params.limit ?? 24, 1), 100)
    const offset = Math.max(params.offset ?? 0, 0)
    const whereClauses = ["is_available = 1"]
    const values: Array<string | number> = []
    const scoreClauses: string[] = []
    const scoreValues: Array<string | number> = []

    // Videos marked as "not a JAV video" are hidden from every search, including
    // the natural-language and suggestion paths that build on this query.
    if (!params.includeExcluded) {
        whereClauses.push("is_excluded = 0")
    }

    const addLikeFilter = (column: string, value?: string) => {
        if (!value?.trim()) {
            return
        }

        whereClauses.push(`${column} LIKE ?`)
        values.push(`%${normalizeSearchText(value)}%`)
    }

    const terms = splitSearchTerms(params.q)
    const alternatives = (params.alternatives ?? []).map(splitSearchTerms).filter(group => group.length)
    if (terms.length && alternatives.length) {
        const groups = [terms, ...alternatives]
        whereClauses.push("(" + groups.map(group =>
            "(" + group.map(() => "instr(search_text, ?) > 0").join(" AND ") + ")"
        ).join(" OR ") + ")")
        values.push(...groups.flat())
    }
    const normalizedQuery = params.q?.trim()
        ? normalizeSearchText(params.q)
        : null

    for (const term of terms) {
        if (!alternatives.length) {
            whereClauses.push("search_text LIKE ?")
            values.push(`%${term}%`)
        }

        scoreClauses.push(`
            CASE WHEN LOWER(COALESCE(code, '')) = ? THEN 120 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(title, '')) = ? THEN 80 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(title, '')) LIKE ? THEN 45 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(filename, '')) LIKE ? THEN 35 ELSE 0 END +
            CASE WHEN actress_text LIKE ? THEN 30 ELSE 0 END +
            CASE WHEN tag_text LIKE ? THEN 36 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(studio, '')) LIKE ? THEN 20 ELSE 0 END +
            CASE WHEN search_text LIKE ? THEN 8 ELSE 0 END
        `)
        scoreValues.push(
            term,
            term,
            `${term}%`,
            `${term}%`,
            `%${term}%`,
            `%${term}%`,
            `%${term}%`,
            `%${term}%`
        )
    }

    if (normalizedQuery) {
        scoreClauses.push(`
            CASE WHEN LOWER(COALESCE(code, '')) = ? THEN 160 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(title, '')) = ? THEN 110 ELSE 0 END +
            CASE WHEN LOWER(COALESCE(title, '')) LIKE ? THEN 60 ELSE 0 END +
            CASE WHEN tag_text LIKE ? THEN 45 ELSE 0 END +
            CASE WHEN actress_text LIKE ? THEN 35 ELSE 0 END
        `)
        scoreValues.push(
            normalizedQuery,
            normalizedQuery,
            `${normalizedQuery}%`,
            `%${normalizedQuery}%`,
            `%${normalizedQuery}%`
        )
    }

    addLikeFilter("actress_text", params.actress)
    addLikeFilter("tag_text", params.tag)
    addLikeFilter("LOWER(COALESCE(studio, ''))", params.studio)
    addLikeFilter("LOWER(COALESCE(code, ''))", params.code)

    for (const tag of params.includeTags ?? []) {
        if (!tag.trim()) {
            continue
        }

        const normalizedTag = normalizeSearchText(tag)
        whereClauses.push("tag_text LIKE ?")
        values.push(`%${normalizedTag}%`)
        scoreClauses.push("CASE WHEN tag_text LIKE ? THEN 55 ELSE 0 END")
        scoreValues.push(`%${normalizedTag}%`)
    }

    for (const tag of params.excludeTags ?? []) {
        if (!tag.trim()) {
            continue
        }

        const normalizedTag = normalizeSearchText(tag)
        whereClauses.push("tag_text NOT LIKE ?")
        values.push(`%${normalizedTag}%`)
    }

    if (typeof params.yearFrom === "number" && Number.isFinite(params.yearFrom)) {
        whereClauses.push("year >= ?")
        values.push(params.yearFrom)
    }

    if (typeof params.yearTo === "number" && Number.isFinite(params.yearTo)) {
        whereClauses.push("year <= ?")
        values.push(params.yearTo)
    }

    if (params.metadataStatus?.trim()) {
        whereClauses.push("metadata_status = ?")
        values.push(params.metadataStatus.trim().toLowerCase())
    }

    const whereSql = whereClauses.length
        ? `WHERE ${whereClauses.join(" AND ")}`
        : ""

    const relevanceSql = scoreClauses.length
        ? scoreClauses.join(" + ")
        : "0"

    const sortSql = (() => {
        switch (params.sort) {
            case "title":
                return "title COLLATE NOCASE ASC, filename COLLATE NOCASE ASC"
            case "year":
                return "year DESC, title COLLATE NOCASE ASC, filename COLLATE NOCASE ASC"
            case "runtime":
                return "runtime_minutes DESC, title COLLATE NOCASE ASC, filename COLLATE NOCASE ASC"
            case "recent":
                return "last_scanned_at DESC, title COLLATE NOCASE ASC, filename COLLATE NOCASE ASC"
            case "relevance":
            default:
                return `
                    relevance_score DESC,
                    CASE WHEN code IS NULL THEN 1 ELSE 0 END,
                    last_scanned_at DESC,
                    title COLLATE NOCASE ASC,
                    filename COLLATE NOCASE ASC
                `
        }
    })()

    const total = (
        fastify.db
            .prepare(
                `
                SELECT COUNT(*) AS count
                FROM library_item
                ${whereSql}
                `
            )
            .get(...values) as { count: number }
    ).count

    const rows = fastify.db
        .prepare(
            `
            SELECT
                id,
                video_path,
                root_path,
                relative_path,
                filename,
                title,
                code,
                studio,
                actresses,
                tags,
                plot,
                year,
                runtime_minutes,
                thumbnail_path,
                nfo_path,
                metadata_status,
                is_available,
                file_size,
                modified_at,
                last_scanned_at,
                (${relevanceSql}) AS relevance_score
            FROM library_item
            ${whereSql}
            ORDER BY ${sortSql}, id ASC
            LIMIT ?
            OFFSET ?
            `
        )
        .all(...scoreValues, ...values, limit, offset) as LibraryItemRow[]

    return {
        items: rows.map(mapLibraryItem),
        total,
        limit,
        offset,
    }
}

export const getLibrarySuggestions = (
    fastify: FastifyInstance,
    query: string
): LibrarySuggestion[] => {
    const normalized = normalizeSearchText(query)
    if (!normalized) {
        return []
    }

    const terms = splitSearchTerms(query)

    const rows = fastify.db
        .prepare(
            `
            SELECT
                title,
                code,
                studio,
                actresses,
                tags
            FROM library_item
            WHERE is_available = 1
              AND is_excluded = 0
              AND search_text LIKE ?
            ORDER BY last_scanned_at DESC
            LIMIT 40
            `
        )
        .all(`%${normalized}%`) as Array<{
        title: string | null
        code: string | null
        studio: string | null
        actresses: string
        tags: string
    }>

    const suggestions: Array<LibrarySuggestion & { score: number }> = []
    const seen = new Set<string>()
    const pushSuggestion = (
        value: string | null,
        kind: LibrarySuggestion["kind"]
    ) => {
        const normalizedValue = value?.trim()
        if (!normalizedValue) {
            return
        }

        const haystack = normalizeSearchText(normalizedValue)
        if (!terms.every((term) => haystack.includes(term))) {
            return
        }

        const key = `${kind}:${haystack}`
        if (seen.has(key)) {
            return
        }

        seen.add(key)
        let score = 0
        if (haystack === normalized) score += 80
        if (haystack.startsWith(normalized)) score += 35
        for (const term of terms) {
            if (haystack.startsWith(term)) score += 15
            if (haystack.includes(term)) score += 6
        }

        if (kind === "tag") score += 12
        if (kind === "actress") score += 8
        if (kind === "code") score += 10

        suggestions.push({ value: normalizedValue, kind, score })
    }

    for (const row of rows) {
        pushSuggestion(row.title, "title")
        pushSuggestion(row.code, "code")
        pushSuggestion(row.studio, "studio")

        for (const actress of parseJsonArray(row.actresses)) {
            pushSuggestion(actress, "actress")
        }

        for (const tag of parseJsonArray(row.tags)) {
            pushSuggestion(tag, "tag")
        }
    }

    return suggestions
        .sort((a, b) => b.score - a.score || a.value.localeCompare(b.value))
        .slice(0, 10)
        .map(({ score: _score, ...suggestion }) => suggestion)
}

export const findMatchingTags = (
    fastify: FastifyInstance,
    query: string
): string[] => {
    const normalized = normalizeSearchText(query)
    if (!normalized) {
        return []
    }

    const terms = splitSearchTerms(query)
    const rows = fastify.db
        .prepare(
            `
            SELECT DISTINCT tags
            FROM library_item
            WHERE is_available = 1
              AND is_excluded = 0
              AND tag_text LIKE ?
            LIMIT 200
            `
        )
        .all(`%${normalized}%`) as Array<{ tags: string }>

    const matched = new Set<string>()
    for (const row of rows) {
        for (const tag of parseJsonArray(row.tags)) {
            const normalizedTag = normalizeSearchText(tag)
            if (terms.every((term) => normalizedTag.includes(term))) {
                matched.add(tag)
            }
        }
    }

    return Array.from(matched).sort((a, b) => a.localeCompare(b)).slice(0, 20)
}

const parsePresetParams = (value: string): LibrarySearchParams => {
    try {
        const parsed = JSON.parse(value) as LibrarySearchParams
        return {
            ...parsed,
            includeTags: Array.isArray(parsed.includeTags) ? parsed.includeTags : [],
            excludeTags: Array.isArray(parsed.excludeTags) ? parsed.excludeTags : [],
        }
    } catch {
        return {
            includeTags: [],
            excludeTags: [],
        }
    }
}

const mapSearchPreset = (row: SearchPresetRow): SearchPreset => ({
    id: row.id,
    name: row.name,
    params: parsePresetParams(row.params_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
})

export const listSearchPresets = (
    fastify: FastifyInstance
): SearchPreset[] => {
    const rows = fastify.db
        .prepare(
            `
            SELECT id, name, params_json, created_at, updated_at
            FROM search_preset
            ORDER BY updated_at DESC, name COLLATE NOCASE ASC
            `
        )
        .all() as SearchPresetRow[]

    return rows.map(mapSearchPreset)
}

export const saveSearchPreset = (
    fastify: FastifyInstance,
    input: CreateSearchPresetInput
): SearchPreset => {
    const existing = fastify.db
        .prepare(
            `
            SELECT id, name, params_json, created_at, updated_at
            FROM search_preset
            WHERE LOWER(name) = LOWER(?)
            `
        )
        .get(input.name.trim()) as SearchPresetRow | undefined

    const presetId = existing?.id ?? randomUUID()
    fastify.db
        .prepare(
            `
            INSERT INTO search_preset (id, name, params_json, created_at, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(name) DO UPDATE SET
                params_json = excluded.params_json,
                updated_at = CURRENT_TIMESTAMP
            `
        )
        .run(
            presetId,
            input.name.trim(),
            JSON.stringify({
                ...input.params,
                includeTags: input.params.includeTags ?? [],
                excludeTags: input.params.excludeTags ?? [],
            })
        )

    const row = fastify.db
        .prepare(
            `
            SELECT id, name, params_json, created_at, updated_at
            FROM search_preset
            WHERE id = ?
            `
        )
        .get(presetId) as SearchPresetRow

    return mapSearchPreset(row)
}

export const deleteSearchPreset = (
    fastify: FastifyInstance,
    presetId: string
) => {
    fastify.db
        .prepare(
            `
            DELETE FROM search_preset
            WHERE id = ?
            `
        )
        .run(presetId)
}

export const getMetadataByCode = (
    fastify: FastifyInstance,
    code: string
): EnrichedMetadata | null => {
    const normalizedCode = code.trim().toUpperCase()
    if (!normalizedCode) {
        return null
    }

    const baseRow = fastify.db
        .prepare(
            `
            SELECT
                j.code AS code,
                j.title AS title,
                s.name AS studio,
                j.runtime_minutes AS runtime_minutes,
                j.release_year AS year
            FROM jav_metadata j
            LEFT JOIN studio s ON s.id = j.studio_id
            WHERE UPPER(j.code) = ?
            `
        )
        .get(normalizedCode) as
        | {
              code: string
              title: string | null
              studio: string | null
              runtime_minutes: number | null
              year: number | null
          }
        | undefined

    if (!baseRow) {
        return null
    }

    const actressRows = fastify.db
        .prepare(
            `
            SELECT a.name
            FROM video_actress va
            INNER JOIN actress a ON a.id = va.actress_id
            WHERE va.jav_code = ?
            ORDER BY va.billing_order ASC, a.name ASC
            `
        )
        .all(normalizedCode) as Array<{ name: string | null }>

    const tagRows = fastify.db
        .prepare(
            `
            SELECT t.tag_name
            FROM video_tag vt
            INNER JOIN tag t ON t.id = vt.tag_id
            WHERE vt.jav_code = ?
            ORDER BY t.tag_name ASC
            `
        )
        .all(normalizedCode) as Array<{ tag_name: string | null }>

    return {
        code: baseRow.code,
        title: baseRow.title,
        studio: baseRow.studio,
        runtimeMinutes: baseRow.runtime_minutes,
        year: baseRow.year,
        actresses: actressRows
            .map((row) => row.name)
            .filter((value): value is string => Boolean(value)),
        tags: tagRows
            .map((row) => row.tag_name)
            .filter((value): value is string => Boolean(value)),
    }
}
