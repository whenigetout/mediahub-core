import { FastifyInstance } from "fastify"
import { randomUUID } from "crypto"
import path from "path"
import {
    CodeKnowledge,
    codePrefix,
    inferCodeCandidates,
    normalizeCode,
} from "./metadata.codes"
import { normalizeValue } from "./metadata.similarity"
import {
    EditableMetadataField,
    MergeableMetadataField,
    MetadataEditorItem,
    MetadataItemListResult,
    MetadataItemQuery,
    MetadataLookupCandidate,
    MetadataMergeInput,
    MetadataMergeLegacyResult,
    MetadataMissingField,
    MetadataMissingSummary,
    MetadataUpdateInput,
    MetadataValueCount,
} from "./metadata.types"

type EditorRow = {
    id: string
    video_path: string
    relative_path: string
    filename: string
    title: string | null
    code: string | null
    studio: string | null
    actresses: string
    actress_text: string
    tags: string
    tag_text: string
    plot: string | null
    year: number | null
    runtime_minutes: number | null
    thumbnail_path: string | null
    nfo_path: string | null
    metadata_status: string
    metadata_source: string | null
    is_manually_edited: number
    edited_fields: string
    manual_edited_at: string | null
    is_excluded: number
    excluded_reason: string | null
    is_available: number
    last_scanned_at: string
}

/**
 * Single source of truth for "this row is missing X". The SQL predicate drives
 * filtering, the JS test drives the per-row badge, so the list can never
 * disagree with the filter that produced it.
 */
const MISSING_FIELD_DEFINITIONS: Array<{
    field: MetadataMissingField
    sql: string
    test: (row: EditorRow) => boolean
}> = [
    {
        field: "code",
        sql: "(code IS NULL OR TRIM(code) = '')",
        test: (row) => !row.code?.trim(),
    },
    {
        field: "title",
        sql: "(title IS NULL OR TRIM(title) = '')",
        test: (row) => !row.title?.trim(),
    },
    {
        field: "actress",
        sql: "(actress_text IS NULL OR TRIM(actress_text) = '')",
        test: (row) => !row.actress_text?.trim(),
    },
    {
        field: "studio",
        sql: "(studio IS NULL OR TRIM(studio) = '')",
        test: (row) => !row.studio?.trim(),
    },
    {
        field: "year",
        sql: "(year IS NULL OR year = 0)",
        test: (row) => !row.year,
    },
    {
        field: "runtime",
        sql: "(runtime_minutes IS NULL OR runtime_minutes = 0)",
        test: (row) => !row.runtime_minutes,
    },
    {
        field: "plot",
        sql: "(plot IS NULL OR TRIM(plot) = '')",
        test: (row) => !row.plot?.trim(),
    },
    {
        field: "thumbnail",
        sql: "(thumbnail_path IS NULL OR TRIM(thumbnail_path) = '')",
        test: (row) => !row.thumbnail_path?.trim(),
    },
]

const MISSING_FIELDS = MISSING_FIELD_DEFINITIONS.map((definition) => definition.field)

const missingFieldSql = (field: MetadataMissingField) =>
    MISSING_FIELD_DEFINITIONS.find((definition) => definition.field === field)?.sql ??
    "0"

const EDITOR_COLUMNS = `
    id,
    video_path,
    relative_path,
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
    metadata_source,
    is_manually_edited,
    edited_fields,
    manual_edited_at,
    is_excluded,
    excluded_reason,
    is_available,
    last_scanned_at
`

const parseJsonArray = (value: string | null): string[] => {
    if (!value) {
        return []
    }

    try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed)
            ? parsed
                  .filter((entry): entry is string => typeof entry === "string")
                  .map((entry) => entry.trim())
                  .filter(Boolean)
            : []
    } catch {
        return []
    }
}

const normalizeText = (value: string | null | undefined) => {
    const trimmed = value?.trim()
    return trimmed ? trimmed : null
}

/** Deduplicates a string list case-insensitively, keeping first-seen order. */
export const uniqueValues = (values: string[]) => {
    const seen = new Set<string>()
    const result: string[] = []

    for (const value of values) {
        const trimmed = value.trim()
        if (!trimmed) {
            continue
        }

        const key = normalizeValue(trimmed)
        if (seen.has(key)) {
            continue
        }

        seen.add(key)
        result.push(trimmed)
    }

    return result
}

const buildSearchText = (input: {
    filename: string
    title: string | null
    code: string | null
    studio: string | null
    actresses: string[]
    tags: string[]
    plot: string | null
}) =>
    [
        input.filename,
        input.title,
        input.code,
        input.studio,
        input.actresses.join(" "),
        input.tags.join(" "),
        input.plot,
    ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()

const missingFieldsFor = (row: EditorRow) =>
    MISSING_FIELD_DEFINITIONS.filter((definition) => definition.test(row)).map(
        (definition) => definition.field
    )

const mapEditorItem = (
    row: EditorRow,
    inferredCodes: MetadataEditorItem["inferredCodes"] = []
): MetadataEditorItem => ({
    id: row.id,
    videoPath: row.video_path,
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
    metadataSource: row.metadata_source,
    isManuallyEdited: Boolean(row.is_manually_edited),
    editedFields: parseJsonArray(row.edited_fields),
    manualEditedAt: row.manual_edited_at,
    isAvailable: Boolean(row.is_available),
    lastScannedAt: row.last_scanned_at,
    isExcluded: Boolean(row.is_excluded),
    excludedReason: row.excluded_reason,
    missingFields: missingFieldsFor(row),
    inferredCodes,
})

type CodeKnowledgeCache = { knowledge: CodeKnowledge; builtAt: number }

let codeKnowledgeCache: CodeKnowledgeCache | null = null
const CODE_KNOWLEDGE_TTL_MS = 60_000

/**
 * Which codes and letter prefixes already exist locally. Used to score inferred
 * codes: a guess matching something already in the database is far more
 * trustworthy than one that only appears in a file name.
 */
export const getCodeKnowledge = (
    fastify: FastifyInstance,
    options?: { refresh?: boolean }
): CodeKnowledge => {
    if (
        !options?.refresh &&
        codeKnowledgeCache &&
        Date.now() - codeKnowledgeCache.builtAt < CODE_KNOWLEDGE_TTL_MS
    ) {
        return codeKnowledgeCache.knowledge
    }

    const knownCodes = new Set<string>()
    const knownPrefixes = new Set<string>()

    const rows = fastify.db
        .prepare(
            `
            SELECT code FROM jav_metadata WHERE code IS NOT NULL
            UNION
            SELECT code FROM library_item WHERE code IS NOT NULL AND TRIM(code) <> ''
            `
        )
        .all() as Array<{ code: string | null }>

    for (const row of rows) {
        const code = normalizeCode(row.code ?? "")
        if (!code) {
            continue
        }

        knownCodes.add(code)
        const prefix = codePrefix(code)
        if (prefix) {
            knownPrefixes.add(prefix)
        }
    }

    const knowledge = { knownCodes, knownPrefixes }
    codeKnowledgeCache = { knowledge, builtAt: Date.now() }
    return knowledge
}

export const invalidateCodeKnowledge = () => {
    codeKnowledgeCache = null
}

const buildMissingSummary = (fastify: FastifyInstance) => {
    const selections = MISSING_FIELD_DEFINITIONS.map(
        (definition) =>
            `SUM(CASE WHEN is_excluded = 0 AND ${definition.sql} THEN 1 ELSE 0 END) AS "${definition.field}"`
    ).join(",\n                ")

    // Missing-field numbers deliberately ignore excluded rows: they describe the
    // work left in the JAV library, which is what the counts section is for.
    const row = fastify.db
        .prepare(
            `
            SELECT
                COUNT(*) AS totalItems,
                SUM(CASE WHEN is_available = 1 THEN 1 ELSE 0 END) AS availableItems,
                SUM(
                    CASE WHEN is_excluded = 0 AND is_manually_edited = 1 THEN 1 ELSE 0 END
                ) AS manuallyEditedItems,
                SUM(CASE WHEN is_excluded = 1 THEN 1 ELSE 0 END) AS excludedItems,
                SUM(
                    CASE
                        WHEN is_excluded = 0
                         AND is_available = 1
                         AND (code IS NULL OR TRIM(code) = '')
                        THEN 1
                        ELSE 0
                    END
                ) AS possibleNonJavItems,
                SUM(
                    CASE
                        WHEN is_excluded = 0
                         AND is_available = 1
                         AND code IS NOT NULL
                         AND TRIM(code) <> ''
                         AND (thumbnail_path IS NULL OR TRIM(thumbnail_path) = '')
                        THEN 1
                        ELSE 0
                    END
                ) AS javMissingArtworkItems,
                ${selections}
            FROM library_item
            `
        )
        .get() as Record<string, number | null>

    const missing = {} as MetadataMissingSummary
    for (const field of MISSING_FIELDS) {
        missing[field] = row[field] ?? 0
    }

    return {
        missing,
        totalItems: row.totalItems ?? 0,
        availableItems: row.availableItems ?? 0,
        manuallyEditedItems: row.manuallyEditedItems ?? 0,
        excludedItems: row.excludedItems ?? 0,
        possibleNonJavItems: row.possibleNonJavItems ?? 0,
        javMissingArtworkItems: row.javMissingArtworkItems ?? 0,
    }
}

export const getMissingMetadataSummary = (fastify: FastifyInstance) =>
    buildMissingSummary(fastify)

export const listEditorItems = (
    fastify: FastifyInstance,
    query: MetadataItemQuery
): MetadataItemListResult => {
    const limit = Math.min(Math.max(query.limit ?? 30, 1), 200)
    const offset = Math.max(query.offset ?? 0, 0)
    const where: string[] = []
    const values: Array<string | number> = []

    if (!query.includeUnavailable) {
        where.push("is_available = 1")
    }

    const excludedMode = query.excluded ?? "hide"
    if (excludedMode === "hide") {
        where.push("is_excluded = 0")
    } else if (excludedMode === "only") {
        where.push("is_excluded = 1")
    }

    // "No code at all" is the practical signal for the amateur and non-JAV files
    // that ended up in the library, and it is cheap to express in SQL.
    if (query.possibleNonJav) {
        where.push("(code IS NULL OR TRIM(code) = '')")
    }

    const search = query.q?.trim()
    if (search) {
        const like = `%${search.toLowerCase().replace(/[-_/]+/g, " ")}%`
        where.push(
            "(search_text LIKE ? OR LOWER(COALESCE(title, '')) LIKE ? OR LOWER(COALESCE(code, '')) LIKE ? OR LOWER(filename) LIKE ? OR LOWER(relative_path) LIKE ?)"
        )
        values.push(like, like, like, like, like)
    }

    const requestedMissing = (query.missing ?? []).filter((field) =>
        MISSING_FIELDS.includes(field)
    )
    if (requestedMissing.length) {
        const predicates = requestedMissing.map((field) => missingFieldSql(field))
        where.push(
            query.missingMode === "all"
                ? `(${predicates.join(" AND ")})`
                : `(${predicates.join(" OR ")})`
        )
    }

    if (query.status && query.status !== "all") {
        where.push("metadata_status = ?")
        values.push(query.status)
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""

    const sortSql = (() => {
        switch (query.sort) {
            case "title":
                return "COALESCE(NULLIF(TRIM(title), ''), filename) COLLATE NOCASE ASC"
            case "year":
                return "CASE WHEN year IS NULL THEN 1 ELSE 0 END, year DESC, filename COLLATE NOCASE ASC"
            case "code":
                return "CASE WHEN code IS NULL OR TRIM(code) = '' THEN 1 ELSE 0 END, code COLLATE NOCASE ASC, filename COLLATE NOCASE ASC"
            case "edited":
                return "CASE WHEN is_manually_edited = 1 THEN 0 ELSE 1 END, manual_edited_at DESC, filename COLLATE NOCASE ASC"
            case "incomplete": {
                // Fewest columns missing first: the quickest wins for a cleanup pass.
                const completeness = MISSING_FIELD_DEFINITIONS.map(
                    (definition) => `(CASE WHEN ${definition.sql} THEN 1 ELSE 0 END)`
                ).join(" + ")
                return `${completeness} ASC, COALESCE(NULLIF(TRIM(title), ''), filename) COLLATE NOCASE ASC`
            }
            case "recent":
            default:
                return "last_scanned_at DESC, filename COLLATE NOCASE ASC"
        }
    })()

    const total = (
        fastify.db
            .prepare(`SELECT COUNT(*) AS count FROM library_item ${whereSql}`)
            .get(...values) as { count: number }
    ).count

    const rows = fastify.db
        .prepare(
            `
            SELECT ${EDITOR_COLUMNS}
            FROM library_item
            ${whereSql}
            ORDER BY ${sortSql}
            LIMIT ?
            OFFSET ?
            `
        )
        .all(...values, limit, offset) as EditorRow[]

    const knowledge = getCodeKnowledge(fastify)

    return {
        items: rows.map((row) =>
            mapEditorItem(
                row,
                // Only offer code guesses for rows that have no code yet; an
                // existing code is what the editor will look up instead.
                row.code?.trim()
                    ? []
                    : inferCodeCandidates(
                          {
                              filename: row.filename,
                              title: row.title,
                              folderName: path.basename(path.dirname(row.relative_path)),
                          },
                          knowledge
                      )
            )
        ),
        total,
        limit,
        offset,
        librarySummary: buildMissingSummary(fastify),
    }
}

export const getEditorItem = (
    fastify: FastifyInstance,
    itemId: string
): MetadataEditorItem | null => {
    const row = fastify.db
        .prepare(`SELECT ${EDITOR_COLUMNS} FROM library_item WHERE id = ?`)
        .get(itemId) as EditorRow | undefined

    if (!row) {
        return null
    }

    return mapEditorItem(
        row,
        inferCodeCandidates(
            {
                filename: row.filename,
                title: row.title,
                folderName: path.basename(path.dirname(row.relative_path)),
            },
            getCodeKnowledge(fastify)
        )
    )
}

/* ------------------------------------------------------------------ *
 * Editing a single item
 * ------------------------------------------------------------------ */

const recordChange = (
    fastify: FastifyInstance,
    input: {
        itemId: string | null
        scope?: string
        field: string
        action: string
        oldValue: string | null
        newValue: string | null
        source?: string | null
    }
) => {
    fastify.db
        .prepare(
            `
            INSERT INTO metadata_change_log (
                id, item_id, scope, field, action, old_value, new_value, source, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `
        )
        .run(
            randomUUID(),
            input.itemId,
            input.scope ?? "item",
            input.field,
            input.action,
            input.oldValue,
            input.newValue,
            input.source ?? null
        )
}

const sameStringList = (left: string[], right: string[]) =>
    left.length === right.length && left.every((value, index) => value === right[index])

/**
 * Applies a partial update. Only keys present in `input` are touched, so the
 * editor can save one field without clearing the rest. Every changed field is
 * appended to edited_fields, which is what keeps the next library scan from
 * overwriting the change.
 */
export const updateItemMetadata = (
    fastify: FastifyInstance,
    itemId: string,
    input: MetadataUpdateInput,
    options?: { source?: string; action?: string }
): MetadataEditorItem | null => {
    const row = fastify.db
        .prepare(`SELECT ${EDITOR_COLUMNS} FROM library_item WHERE id = ?`)
        .get(itemId) as EditorRow | undefined

    if (!row) {
        return null
    }

    const has = (key: keyof MetadataUpdateInput) =>
        Object.prototype.hasOwnProperty.call(input, key)

    const nextTitle = has("title") ? normalizeText(input.title ?? null) : row.title
    const nextCode = has("code")
        ? normalizeText(input.code ?? null)?.toUpperCase() ?? null
        : row.code
    const nextStudio = has("studio") ? normalizeText(input.studio ?? null) : row.studio
    const nextPlot = has("plot") ? normalizeText(input.plot ?? null) : row.plot
    const nextYear = has("year") ? input.year ?? null : row.year
    const nextRuntime = has("runtimeMinutes")
        ? input.runtimeMinutes ?? null
        : row.runtime_minutes
    const previousActresses = parseJsonArray(row.actresses)
    const previousTags = parseJsonArray(row.tags)
    const nextActresses = has("actresses")
        ? uniqueValues(input.actresses ?? [])
        : previousActresses
    const nextTags = has("tags") ? uniqueValues(input.tags ?? []) : previousTags

    const changedFields: EditableMetadataField[] = []
    if (nextTitle !== row.title) changedFields.push("title")
    if (nextCode !== row.code) changedFields.push("code")
    if (nextStudio !== row.studio) changedFields.push("studio")
    if (nextPlot !== row.plot) changedFields.push("plot")
    if (nextYear !== row.year) changedFields.push("year")
    if (nextRuntime !== row.runtime_minutes) changedFields.push("runtimeMinutes")
    if (!sameStringList(nextActresses, previousActresses)) changedFields.push("actresses")
    if (!sameStringList(nextTags, previousTags)) changedFields.push("tags")

    if (!changedFields.length) {
        return mapEditorItem(row)
    }

    const editedFields = Array.from(
        new Set([...parseJsonArray(row.edited_fields), ...changedFields])
    )
    const actressText = nextActresses.join(" ").toLowerCase()
    const tagText = nextTags.join(" ").toLowerCase()
    const searchText = buildSearchText({
        filename: row.filename,
        title: nextTitle,
        code: nextCode,
        studio: nextStudio,
        actresses: nextActresses,
        tags: nextTags,
        plot: nextPlot,
    })
    const metadataStatus = nextTitle || nextCode ? "partial" : "missing"
    const source = options?.source ?? "manual"
    const action = options?.action ?? "update"

    const commit = fastify.db.transaction(() => {
        fastify.db
            .prepare(
                `
                UPDATE library_item
                SET title = ?,
                    code = ?,
                    studio = ?,
                    actresses = ?,
                    actress_text = ?,
                    tags = ?,
                    tag_text = ?,
                    plot = ?,
                    year = ?,
                    runtime_minutes = ?,
                    search_text = ?,
                    metadata_status = ?,
                    is_manually_edited = 1,
                    edited_fields = ?,
                    metadata_source = ?,
                    manual_edited_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                `
            )
            .run(
                nextTitle,
                nextCode,
                nextStudio,
                JSON.stringify(nextActresses),
                actressText,
                JSON.stringify(nextTags),
                tagText,
                nextPlot,
                nextYear,
                nextRuntime,
                searchText,
                metadataStatus,
                JSON.stringify(editedFields),
                source,
                itemId
            )

        const logField = (field: string, oldValue: string | null, newValue: string | null) =>
            recordChange(fastify, {
                itemId,
                field,
                action,
                oldValue,
                newValue,
                source,
            })

        const asText = (value: number | null) =>
            value === null || value === undefined ? null : String(value)

        if (changedFields.includes("title")) logField("title", row.title, nextTitle)
        if (changedFields.includes("code")) logField("code", row.code, nextCode)
        if (changedFields.includes("studio")) logField("studio", row.studio, nextStudio)
        if (changedFields.includes("plot")) logField("plot", row.plot, nextPlot)
        if (changedFields.includes("year")) logField("year", asText(row.year), asText(nextYear))
        if (changedFields.includes("runtimeMinutes"))
            logField(
                "runtimeMinutes",
                asText(row.runtime_minutes),
                asText(nextRuntime)
            )
        if (changedFields.includes("actresses"))
            logField(
                "actresses",
                JSON.stringify(previousActresses),
                JSON.stringify(nextActresses)
            )
        if (changedFields.includes("tags"))
            logField("tags", JSON.stringify(previousTags), JSON.stringify(nextTags))
    })

    commit()
    invalidateCodeKnowledge()

    return getEditorItem(fastify, itemId)
}

/* ------------------------------------------------------------------ *
 * Distinct values and merging
 * ------------------------------------------------------------------ */

export const listMergeableValues = (
    fastify: FastifyInstance,
    field: MergeableMetadataField,
    options?: {
        q?: string
        limit?: number
        includeUnavailable?: boolean
        includeExcluded?: boolean
    }
) => {
    const limit = Math.min(Math.max(options?.limit ?? 3000, 1), 10_000)
    const counts = new Map<string, number>()
    const unavailableFilter = options?.includeUnavailable ? "" : "AND is_available = 1"
    // Values that only exist on non-JAV rows are not offered for merging: those
    // files are out of the library's scope by the user's own marking.
    const excludedFilter = options?.includeExcluded ? "" : "AND is_excluded = 0"

    if (field === "studio") {
        const rows = fastify.db
            .prepare(
                `
                SELECT studio AS value, COUNT(*) AS count
                FROM library_item
                WHERE studio IS NOT NULL AND TRIM(studio) <> ''
                  ${unavailableFilter}
                  ${excludedFilter}
                GROUP BY LOWER(TRIM(studio))
                ORDER BY count DESC, value COLLATE NOCASE ASC
                `
            )
            .all() as Array<{ value: string; count: number }>

        for (const row of rows) {
            counts.set(row.value, row.count)
        }
    } else {
        const column = field === "actress" ? "actresses" : "tags"
        const rows = fastify.db
            .prepare(
                `
                SELECT ${column} AS values_json
                FROM library_item
                WHERE ${column} <> '[]'
                  ${unavailableFilter}
                  ${excludedFilter}
                `
            )
            .all() as Array<{ values_json: string }>

        for (const row of rows) {
            // One row counts once per value even if the JSON array repeats it.
            const seenInRow = new Set<string>()
            for (const value of parseJsonArray(row.values_json)) {
                const key = normalizeValue(value)
                if (!key || seenInRow.has(key)) {
                    continue
                }

                seenInRow.add(key)
                counts.set(value, (counts.get(value) ?? 0) + 1)
            }
        }
    }

    const search = options?.q ? normalizeValue(options.q) : null
    const values: MetadataValueCount[] = Array.from(counts.entries())
        .filter(([value]) => !search || normalizeValue(value).includes(search))
        .map(([value, count]) => ({ value, count }))
        .sort(
            (left, right) =>
                right.count - left.count || left.value.localeCompare(right.value)
        )

    return {
        values: values.slice(0, limit),
        distinctValues: values.length,
        truncated: values.length > limit,
    }
}

export const listValueCounts = (
    fastify: FastifyInstance,
    field: MergeableMetadataField,
    options?: { includeUnavailable?: boolean }
) => listMergeableValues(fastify, field, options).values

const mergeValueIntoArray = (
    values: string[],
    sources: Set<string>,
    target: string
) => {
    const targetKey = normalizeValue(target)
    const result: string[] = []
    let replaced = false

    for (const value of values) {
        const key = normalizeValue(value)
        if (sources.has(key)) {
            if (
                !replaced &&
                !result.some((entry) => normalizeValue(entry) === targetKey)
            ) {
                // The target keeps the position of the first value it replaces.
                result.push(target)
            }

            replaced = true
            continue
        }

        if (!result.some((entry) => normalizeValue(entry) === key)) {
            result.push(value)
        }
    }

    return { values: result, replaced }
}

type LegacyTableInfo = {
    valueTable: string
    valueColumn: string
    joinTable: string | null
    joinValueColumn: string | null
    ownerTable: string | null
    ownerColumn: string | null
}

/**
 * The legacy, code-keyed tables that the scanner reads when enriching a file.
 * They are declared here rather than discovered at runtime because the column
 * names are part of this database's existing contract.
 */
const LEGACY_TABLES: Record<MergeableMetadataField, LegacyTableInfo> = {
    actress: {
        valueTable: "actress",
        valueColumn: "name",
        joinTable: "video_actress",
        joinValueColumn: "actress_id",
        ownerTable: null,
        ownerColumn: null,
    },
    tag: {
        valueTable: "tag",
        valueColumn: "tag_name",
        joinTable: "video_tag",
        joinValueColumn: "tag_id",
        ownerTable: null,
        ownerColumn: null,
    },
    studio: {
        valueTable: "studio",
        valueColumn: "name",
        joinTable: null,
        joinValueColumn: null,
        ownerTable: "jav_metadata",
        ownerColumn: "studio_id",
    },
}

const tableExists = (fastify: FastifyInstance, table: string) =>
    Boolean(
        fastify.db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
            .get(table)
    )

/**
 * Renames or repoints the legacy metadata tables.
 *
 * A merge that only touched library_item would be undone the next time a file
 * with the same code was scanned, because the scanner enriches from these
 * tables. Missing tables, or rows the update rejects, are reported instead of
 * failing the merge.
 */
export const mergeLegacyValues = (
    fastify: FastifyInstance,
    field: MergeableMetadataField,
    sources: string[],
    target: string
): MetadataMergeLegacyResult => {
    const info = LEGACY_TABLES[field]
    const result: MetadataMergeLegacyResult = {
        table: info.valueTable,
        renamed: 0,
        repointed: 0,
        deleted: 0,
        skippedReason: null,
    }

    if (!tableExists(fastify, info.valueTable)) {
        result.skippedReason = `${info.valueTable} table is not present`
        return result
    }

    const sourceKeys = sources.map((source) => normalizeValue(source))

    try {
        const commit = fastify.db.transaction(() => {
            const placeholders = sourceKeys.map(() => "?").join(", ")
            const sourceRows = fastify.db
                .prepare(
                    `
                    SELECT id FROM ${info.valueTable}
                    WHERE LOWER(TRIM(${info.valueColumn})) IN (${placeholders})
                    `
                )
                .all(...sourceKeys) as Array<{ id: string }>

            if (!sourceRows.length) {
                result.skippedReason = "no matching legacy rows"
                return
            }

            const sourceIds = sourceRows.map((row) => row.id)
            const targetRow = fastify.db
                .prepare(
                    `
                    SELECT id FROM ${info.valueTable}
                    WHERE LOWER(TRIM(${info.valueColumn})) = ?
                    `
                )
                .get(normalizeValue(target)) as { id: string } | undefined

            let targetId: string | null = targetRow?.id ?? null

            if (!targetId) {
                if (sourceIds.length === 1) {
                    fastify.db
                        .prepare(
                            `UPDATE ${info.valueTable} SET ${info.valueColumn} = ? WHERE id = ?`
                        )
                        .run(target, sourceIds[0])
                    result.renamed = 1
                    targetId = sourceIds[0]
                    sourceIds.length = 0
                } else {
                    targetId = randomUUID()
                    fastify.db
                        .prepare(
                            `INSERT INTO ${info.valueTable} (id, ${info.valueColumn}) VALUES (?, ?)`
                        )
                        .run(targetId, target)
                    result.renamed = 1
                }
            }

            if (info.joinTable && info.joinValueColumn && targetId && sourceIds.length) {
                // OR REPLACE resolves a row that would otherwise collide on the
                // (code, value) primary key after the merge.
                const updated = fastify.db
                    .prepare(
                        `
                        UPDATE OR REPLACE ${info.joinTable}
                        SET ${info.joinValueColumn} = ?
                        WHERE ${info.joinValueColumn} IN (${sourceIds
                            .map(() => "?")
                            .join(", ")})
                        `
                    )
                    .run(targetId, ...sourceIds)
                result.repointed += updated.changes
            }

            if (info.ownerTable && info.ownerColumn && targetId && sourceIds.length) {
                const updated = fastify.db
                    .prepare(
                        `
                        UPDATE ${info.ownerTable}
                        SET ${info.ownerColumn} = ?
                        WHERE ${info.ownerColumn} IN (${sourceIds
                            .map(() => "?")
                            .join(", ")})
                        `
                    )
                    .run(targetId, ...sourceIds)
                result.repointed += updated.changes
            }

            if (targetId && sourceIds.length) {
                const deleted = fastify.db
                    .prepare(
                        `DELETE FROM ${info.valueTable} WHERE id IN (${sourceIds
                            .map(() => "?")
                            .join(", ")}) AND id <> ?`
                    )
                    .run(...sourceIds, targetId)
                result.deleted = deleted.changes
            }
        })

        commit()
    } catch (error) {
        result.skippedReason =
            error instanceof Error ? error.message : "legacy merge failed"
    }

    return result
}

export const mergeFieldValues = (
    fastify: FastifyInstance,
    input: MetadataMergeInput
) => {
    const target = input.target.trim()
    const sources = uniqueValues(input.sources.filter((source) => source !== target))
    const sourceKeys = new Set(
        sources.map((source) => normalizeValue(source)).filter(Boolean)
    )

    if (!target || !sourceKeys.size) {
        return { updatedItems: 0, affectedItemIds: [], legacy: [] }
    }

    const arrayColumn = input.field === "actress" ? "actresses" : "tags"
    const excludedFilter = input.includeExcluded ? "" : "AND is_excluded = 0"
    const rows = (
        input.field === "studio"
            ? fastify.db
                  .prepare(
                      `
                      SELECT ${EDITOR_COLUMNS}
                      FROM library_item
                      WHERE studio IS NOT NULL
                        ${excludedFilter}
                        AND LOWER(TRIM(studio)) IN (${sources
                            .map(() => "?")
                            .join(", ")})
                      `
                  )
                  .all(...sources.map((source) => normalizeValue(source)))
            : fastify.db
                  .prepare(
                      `
                      SELECT ${EDITOR_COLUMNS}
                      FROM library_item
                      WHERE ${arrayColumn} <> '[]'
                        ${excludedFilter}
                      `
                  )
                  .all()
    ) as EditorRow[]

    const affectedItemIds: string[] = []
    const changes: Array<{ itemId: string; oldValue: string; newValue: string }> = []

    const updateRow = fastify.db.prepare(
        `
        UPDATE library_item
        SET studio = ?,
            actresses = ?,
            actress_text = ?,
            tags = ?,
            tag_text = ?,
            search_text = ?,
            is_manually_edited = 1,
            edited_fields = ?,
            metadata_source = 'merge',
            manual_edited_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        `
    )

    const commit = fastify.db.transaction(() => {
        for (const row of rows) {
            const currentActresses = parseJsonArray(row.actresses)
            const currentTags = parseJsonArray(row.tags)
            let nextStudio = row.studio
            let nextActresses = currentActresses
            let nextTags = currentTags
            let touchedField: "studio" | "actresses" | "tags" | null = null
            let oldValue = ""

            if (input.field === "studio") {
                const current = row.studio?.trim() ?? ""
                if (!sourceKeys.has(normalizeValue(current))) {
                    continue
                }

                nextStudio = target
                touchedField = "studio"
                oldValue = current
            } else if (input.field === "actress") {
                const merged = mergeValueIntoArray(currentActresses, sourceKeys, target)
                if (!merged.replaced) {
                    continue
                }

                nextActresses = merged.values
                touchedField = "actresses"
                oldValue = JSON.stringify(currentActresses)
            } else {
                const merged = mergeValueIntoArray(currentTags, sourceKeys, target)
                if (!merged.replaced) {
                    continue
                }

                nextTags = merged.values
                touchedField = "tags"
                oldValue = JSON.stringify(currentTags)
            }

            const editedFields = Array.from(
                new Set([...parseJsonArray(row.edited_fields), touchedField])
            )

            updateRow.run(
                nextStudio,
                JSON.stringify(nextActresses),
                nextActresses.join(" ").toLowerCase(),
                JSON.stringify(nextTags),
                nextTags.join(" ").toLowerCase(),
                buildSearchText({
                    filename: row.filename,
                    title: row.title,
                    code: row.code,
                    studio: nextStudio,
                    actresses: nextActresses,
                    tags: nextTags,
                    plot: row.plot,
                }),
                JSON.stringify(editedFields),
                row.id
            )

            affectedItemIds.push(row.id)
            changes.push({
                itemId: row.id,
                oldValue,
                newValue:
                    touchedField === "studio"
                        ? target
                        : JSON.stringify(
                              touchedField === "actresses" ? nextActresses : nextTags
                          ),
            })
        }

        for (const change of changes) {
            recordChange(fastify, {
                itemId: change.itemId,
                field: input.field,
                action: "merge",
                oldValue: change.oldValue,
                newValue: change.newValue,
                source: "merge",
            })
        }

        // One extra row records the merge itself, so the change log explains
        // which names were clubbed together even after the items are edited again.
        recordChange(fastify, {
            itemId: null,
            scope: "merge",
            field: input.field,
            action: "merge",
            oldValue: JSON.stringify(sources),
            newValue: target,
            source: "merge",
        })
    })

    commit()
    invalidateCodeKnowledge()

    const legacy: MetadataMergeLegacyResult[] = []
    if (input.includeLegacy !== false) {
        legacy.push(mergeLegacyValues(fastify, input.field, sources, target))
    }

    return { updatedItems: affectedItemIds.length, affectedItemIds, legacy }
}

/* ------------------------------------------------------------------ *
 * Items that need fetching, and the provider cache
 * ------------------------------------------------------------------ */

export const listItemsForFetch = (
    fastify: FastifyInstance,
    options: {
        missingField?: MetadataMissingField
        limit?: number
        includeUnavailable?: boolean
        includeExcluded?: boolean
    }
) => {
    const field = options.missingField ?? "code"
    // A large ceiling, because "fix every file that is missing artwork" is a
    // legitimate request; the job reports progress and can be cancelled.
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 50_000)

    const rows = fastify.db
        .prepare(
            `
            SELECT ${EDITOR_COLUMNS}
            FROM library_item
            WHERE ${missingFieldSql(field)}
              ${options.includeUnavailable ? "" : "AND is_available = 1"}
              ${options.includeExcluded ? "" : "AND is_excluded = 0"}
            ORDER BY
              CASE WHEN code IS NULL OR TRIM(code) = '' THEN 1 ELSE 0 END,
              last_scanned_at DESC,
              filename COLLATE NOCASE ASC
            LIMIT ?
            `
        )
        .all(limit) as EditorRow[]

    const knowledge = getCodeKnowledge(fastify)

    return rows.map((row) =>
        mapEditorItem(
            row,
            inferCodeCandidates(
                {
                    filename: row.filename,
                    title: row.title,
                    folderName: path.basename(path.dirname(row.relative_path)),
                },
                knowledge
            )
        )
    )
}

export const countItemsForFetch = (
    fastify: FastifyInstance,
    options: {
        missingField?: MetadataMissingField
        includeUnavailable?: boolean
        includeExcluded?: boolean
    }
) =>
    (
        fastify.db
            .prepare(
                `
                SELECT COUNT(*) AS count
                FROM library_item
                WHERE ${missingFieldSql(options.missingField ?? "code")}
                  ${options.includeUnavailable ? "" : "AND is_available = 1"}
                  ${options.includeExcluded ? "" : "AND is_excluded = 0"}
                `
            )
            .get() as { count: number }
    ).count

export const readCachedCandidate = (
    fastify: FastifyInstance,
    code: string,
    provider: string,
    maxAgeDays: number
): MetadataLookupCandidate | null => {
    const row = fastify.db
        .prepare(
            `
            SELECT payload_json, fetched_at
            FROM metadata_provider_cache
            WHERE code = ? AND provider = ?
            `
        )
        .get(normalizeCode(code), provider) as
        | { payload_json: string; fetched_at: string }
        | undefined

    if (!row) {
        return null
    }

    const fetchedAt = Date.parse(`${row.fetched_at.replace(" ", "T")}Z`)
    if (
        Number.isFinite(fetchedAt) &&
        Date.now() - fetchedAt > maxAgeDays * 24 * 60 * 60 * 1000
    ) {
        return null
    }

    try {
        const parsed = JSON.parse(row.payload_json) as MetadataLookupCandidate
        return { ...parsed, cached: true }
    } catch {
        return null
    }
}

export const writeCachedCandidate = (
    fastify: FastifyInstance,
    candidate: MetadataLookupCandidate
) => {
    fastify.db
        .prepare(
            `
            INSERT INTO metadata_provider_cache (code, provider, payload_json, fetched_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(code, provider) DO UPDATE SET
                payload_json = excluded.payload_json,
                fetched_at = CURRENT_TIMESTAMP
            `
        )
        .run(
            normalizeCode(candidate.code),
            candidate.provider,
            JSON.stringify({ ...candidate, cached: false })
        )
}

export const getRecentChanges = (fastify: FastifyInstance, limit = 25) => {
    const rows = fastify.db
        .prepare(
            `
            SELECT id, item_id, field, action, old_value, new_value, source, created_at
            FROM metadata_change_log
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?
            `
        )
        .all(Math.min(Math.max(limit, 1), 200)) as Array<{
        id: string
        item_id: string | null
        field: string
        action: string
        old_value: string | null
        new_value: string | null
        source: string | null
        created_at: string
    }>

    return rows.map((row) => ({
        id: row.id,
        itemId: row.item_id,
        field: row.field,
        action: row.action,
        oldValue: row.old_value,
        newValue: row.new_value,
        source: row.source,
        createdAt: row.created_at,
    }))
}

/* ------------------------------------------------------------------ *
 * Marking non-JAV videos, and artwork bookkeeping
 * ------------------------------------------------------------------ */

/**
 * Marks videos as "not a JAV video" (or clears the mark).
 *
 * Excluded rows stay in the database with all their metadata; they simply drop
 * out of searches, lookups, and bulk operations until they are included again.
 * Scanning never changes the flag, so a decision made here survives a rescan.
 */
export const setItemsExcluded = (
    fastify: FastifyInstance,
    input: { itemIds: string[]; excluded: boolean; reason?: string }
) => {
    const ids = Array.from(new Set(input.itemIds.filter(Boolean)))
    const affected: string[] = []

    if (!ids.length) {
        return { updatedItems: 0, affectedItemIds: affected }
    }

    const selectItem = fastify.db.prepare(
        `SELECT id, is_excluded FROM library_item WHERE id = ?`
    )
    const updateItem = fastify.db.prepare(
        `
        UPDATE library_item
        SET is_excluded = ?,
            excluded_reason = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        `
    )

    const commit = fastify.db.transaction(() => {
        for (const id of ids) {
            const row = selectItem.get(id) as
                | { id: string; is_excluded: number }
                | undefined

            if (!row || Boolean(row.is_excluded) === input.excluded) {
                continue
            }

            updateItem.run(
                input.excluded ? 1 : 0,
                input.excluded ? input.reason ?? "not-jav" : null,
                id
            )
            affected.push(id)

            recordChange(fastify, {
                itemId: id,
                field: "isExcluded",
                action: input.excluded ? "exclude" : "include",
                oldValue: row.is_excluded ? "1" : "0",
                newValue: input.excluded ? "1" : "0",
                source: "manual",
            })
        }
    })

    commit()

    return { updatedItems: affected.length, affectedItemIds: affected }
}

/**
 * Records artwork that was written next to the video.
 *
 * The file itself is the durable part: the scanner rediscovers it on the next
 * scan because it is named after the video, so this only has to keep the index
 * in step until then.
 */
export const setItemThumbnailPath = (
    fastify: FastifyInstance,
    itemId: string,
    thumbnailPath: string
) => {
    const row = fastify.db
        .prepare(`SELECT id, thumbnail_path FROM library_item WHERE id = ?`)
        .get(itemId) as { id: string; thumbnail_path: string | null } | undefined

    if (!row) {
        return false
    }

    fastify.db
        .prepare(
            `
            UPDATE library_item
            SET thumbnail_path = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            `
        )
        .run(thumbnailPath, itemId)

    recordChange(fastify, {
        itemId,
        field: "thumbnailPath",
        action: "artwork",
        oldValue: row.thumbnail_path,
        newValue: thumbnailPath,
        source: "artwork",
    })

    return true
}
