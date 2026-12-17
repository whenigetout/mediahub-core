import {
    ApplyResponse,
    ArtworkResult,
    BulkActionResponse,
    DuplicateResponse,
    EditableField,
    EditorSummary,
    ExcludeResponse,
    FetchApplyResponse,
    FetchJob,
    ItemListResponse,
    LookupCandidate,
    LookupResponse,
    MergeableField,
    MergeResponse,
    MetadataDraft,
    MetadataItem,
    MissingField,
    RateLimitOverview,
    SelectionJob,
    SelectionOperation,
    ValueListResponse,
} from "./types"

const METADATA_BASE = "/api/library/metadata"

const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(`${METADATA_BASE}${path}`, {
        cache: "no-store",
        ...init,
    })

    const text = await response.text()
    const payload = text ? (JSON.parse(text) as T & { message?: string }) : ({} as T)

    if (!response.ok) {
        const message =
            (payload as { message?: string }).message ??
            `Request failed with status ${response.status}.`
        throw new Error(message)
    }

    return payload as T
}

const postJson = <T>(path: string, body: unknown) =>
    requestJson<T>(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
    })

/** Converts the form shape into the partial-update shape the backend expects. */
export const draftToUpdate = (draft: MetadataDraft, fields?: EditableField[]) => {
    const update: Record<string, unknown> = {}
    const wanted = (field: EditableField) => !fields || fields.includes(field)

    if (wanted("title")) update.title = draft.title.trim() ? draft.title.trim() : null
    if (wanted("code")) update.code = draft.code.trim() ? draft.code.trim() : null
    if (wanted("studio")) update.studio = draft.studio.trim() ? draft.studio.trim() : null
    if (wanted("plot")) update.plot = draft.plot.trim() ? draft.plot.trim() : null
    if (wanted("actresses")) update.actresses = draft.actresses
    if (wanted("tags")) update.tags = draft.tags

    if (wanted("year")) {
        update.year = draft.year.trim() ? Number.parseInt(draft.year, 10) : null
    }

    if (wanted("runtimeMinutes")) {
        update.runtimeMinutes = draft.runtimeMinutes.trim()
            ? Number.parseInt(draft.runtimeMinutes, 10)
            : null
    }

    return update
}

export type ItemQuery = {
    q?: string
    missing?: MissingField[]
    missingMode?: "any" | "all"
    status?: "all" | "missing" | "partial"
    sort?: string
    limit?: number
    offset?: number
    includeUnavailable?: boolean
    excluded?: "hide" | "only" | "include"
    possibleNonJav?: boolean
}

export const metadataApi = {
    summary: () => requestJson<EditorSummary>("/summary"),

    /** Live pacing state: per-source gaps, cooldowns, and the wait estimate. */
    rateLimit: () => requestJson<RateLimitOverview>("/ratelimit"),

    /**
     * Turns the temporary fast mode on or off. The backend expires it by
     * itself, so the UI never has to remember to switch it back.
     */
    setFastMode: (input: { enabled: boolean; minutes?: number; factor?: number }) =>
        postJson<RateLimitOverview>("/ratelimit/boost", input),

    items: (query: ItemQuery) => {
        const params = new URLSearchParams()
        if (query.q?.trim()) params.set("q", query.q.trim())
        if (query.missing?.length) params.set("missing", query.missing.join(","))
        if (query.missingMode) params.set("missingMode", query.missingMode)
        if (query.status && query.status !== "all") params.set("status", query.status)
        if (query.sort) params.set("sort", query.sort)
        params.set("limit", String(query.limit ?? 30))
        params.set("offset", String(query.offset ?? 0))
        if (query.includeUnavailable) params.set("includeUnavailable", "1")
        if (query.excluded && query.excluded !== "hide") params.set("excluded", query.excluded)
        if (query.possibleNonJav) params.set("possibleNonJav", "1")

        return requestJson<ItemListResponse>(`/items?${params.toString()}`)
    },

    item: (id: string) => requestJson<MetadataItem>(`/items/${encodeURIComponent(id)}`),

    updateItem: (id: string, draft: MetadataDraft, fields?: EditableField[]) =>
        requestJson<MetadataItem>(`/items/${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(draftToUpdate(draft, fields)),
        }),

    values: (field: MergeableField, q?: string, limit = 200) => {
        const params = new URLSearchParams({ field, limit: String(limit) })
        if (q?.trim()) params.set("q", q.trim())
        return requestJson<ValueListResponse>(`/values?${params.toString()}`)
    },

    duplicates: (field: MergeableField, threshold?: number) => {
        const params = new URLSearchParams({ field })
        if (typeof threshold === "number") params.set("threshold", String(threshold))
        return requestJson<DuplicateResponse>(`/duplicates?${params.toString()}`)
    },

    merge: (input: {
        field: MergeableField
        sources: string[]
        target: string
        includeLegacy?: boolean
    }) => postJson<MergeResponse>("/merge", input),

    lookup: (input: {
        itemId?: string
        code?: string
        providers?: string[]
        refresh?: boolean
    }) => postJson<LookupResponse>("/lookup", input),

    apply: (input: {
        itemId: string
        expectedCode?: string
        candidate: LookupCandidate
        alternativeCandidates?: LookupCandidate[]
        overwriteExisting?: boolean
        applyFields?: EditableField[]
    }) => postJson<ApplyResponse>("/apply", input),

    startFetch: (input: {
        missingField?: MissingField
        all?: boolean
        limit?: number
        minConfidence?: number
        includeUnavailable?: boolean
        includeExcluded?: boolean
    }) => postJson<FetchJob>("/fetch", input),

    fetchJob: () => requestJson<FetchJob>("/fetch/current"),

    applyFetch: (input: {
        itemIds?: string[]
        items?: Array<{
            itemId: string
            candidate?: LookupCandidate
            alternativeCandidates?: LookupCandidate[]
            fields?: Record<string, unknown>
            applyFields?: EditableField[]
        }>
        alternativeCandidates?: LookupCandidate[]
        overwriteExisting?: boolean
        applyFields?: EditableField[]
    }) => postJson<FetchApplyResponse>("/fetch/apply", input),

    cancelFetch: () => postJson<FetchJob>("/fetch/cancel", {}),

    exclude: (input: { itemIds: string[]; excluded: boolean; reason?: string }) =>
        postJson<ExcludeResponse>("/exclude", input),

    applyCodes: (input: {
        itemIds?: string[]
        all?: boolean
        minConfidence?: number
        overwriteExisting?: boolean
    }) => postJson<BulkActionResponse>("/apply-codes", input),

    /** Runs artwork or full-metadata fetching over a hand-picked selection. */
    startSelection: (input: {
        itemIds: string[]
        operation: SelectionOperation
        overwriteExisting?: boolean
        minConfidence?: number
        applyFields?: EditableField[]
    }) => postJson<SelectionJob>("/bulk", input),

    selectionJob: () => requestJson<SelectionJob>("/bulk/current"),

    cancelSelection: () => postJson<SelectionJob>("/bulk/cancel", {}),
}

export type { ArtworkResult }
