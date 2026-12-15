export type MissingField =
    | "code"
    | "title"
    | "actress"
    | "studio"
    | "year"
    | "runtime"
    | "plot"
    | "thumbnail"

export type MergeableField = "actress" | "tag" | "studio"

export type EditableField =
    | "title"
    | "code"
    | "studio"
    | "actresses"
    | "tags"
    | "plot"
    | "year"
    | "runtimeMinutes"
    | "artwork"

export type CodeCandidate = {
    code: string
    matchedText: string
    source: "nfo" | "title" | "filename" | "folder"
    pattern: "hyphen" | "space" | "compact"
    confidence: number
    knownLocally: boolean
    reason: string
}

export type MetadataItem = {
    id: string
    videoPath: string
    relativePath: string
    filename: string
    title: string | null
    code: string | null
    studio: string | null
    actresses: string[]
    tags: string[]
    plot: string | null
    year: number | null
    runtimeMinutes: number | null
    thumbnailPath: string | null
    nfoPath: string | null
    metadataStatus: string
    metadataSource: string | null
    isManuallyEdited: boolean
    editedFields: string[]
    manualEditedAt: string | null
    isAvailable: boolean
    lastScannedAt: string
    isExcluded: boolean
    excludedReason: string | null
    missingFields: MissingField[]
    inferredCodes: CodeCandidate[]
}

export type LibrarySummary = {
    missing: Record<MissingField, number>
    totalItems: number
    availableItems: number
    manuallyEditedItems: number
    excludedItems: number
    possibleNonJavItems: number
}

export type ItemListResponse = {
    items: MetadataItem[]
    total: number
    limit: number
    offset: number
    librarySummary: LibrarySummary
}

export type LookupCandidate = {
    provider: string
    providerLabel: string
    code: string
    title: string | null
    studio: string | null
    actresses: string[]
    tags: string[]
    plot: string | null
    year: number | null
    runtimeMinutes: number | null
    releaseDate: string | null
    coverUrl: string | null
    sourceUrl: string | null
    language: string | null
    fieldsFound: string[]
    cached: boolean
}

export type LookupResponse = {
    code: string
    itemId: string | null
    candidates: LookupCandidate[]
    errors: Array<{
        provider: string
        providerLabel: string
        message: string
        /** "rate-limited" means this source is paused and was skipped on purpose. */
        kind?: "rate-limited" | "error"
        /** Epoch millis when a cooling-down source is expected back. */
        resumesAt?: number | null
    }>
}

/**
 * How the backend is pacing its requests to the metadata sites.
 *
 * The editor shows this so a slow batch is never a mystery: each source has a
 * gap between requests, a source that answered 403/429 is paused, and the
 * estimate says how long a code takes with the current pace.
 */
export type RateLimitProvider = {
    id: string
    label: string
    enabled: boolean
    baseUrl: string
    /** Requests one successful lookup costs. */
    callsPerLookup?: number | null
    /** The gap between requests at normal speed. */
    minIntervalMs?: number | null
    /** The gap actually in force (temporary fast mode divides it). */
    effectiveIntervalMs?: number | null
    /** Set while the source is held back after a 403/429. */
    coolingDownUntil: number | null
    blockReason: string | null
    lastStatus: number | null
    requestCount: number
}

export type RateLimitBucket = {
    key: string
    label: string
    minIntervalMs: number
    effectiveIntervalMs: number
    nextAllowedAt: number | null
    blockedUntil: number | null
    blockReason: string | null
    lastStatus: number | null
    lastRequestAt: number | null
    requestCount: number
}

export type RateLimitOverview = {
    cooldownMs: number
    defaultIntervalMs: number
    imageIntervalMs: number
    boost: {
        active: boolean
        factor: number
        expiresAt: number | null
        remainingMs: number
        maxMs: number
    }
    buckets: RateLimitBucket[]
    providers: RateLimitProvider[]
    enabledProviderCount: number
    /** Worst case for one code: every enabled source is asked, in order. */
    perCodeMsWorst: number
    /** Best case: the first enabled source answers. */
    perCodeMsBest: number
    sequentialBatch: boolean
}

export type ArtworkResult = {
    saved: boolean
    path: string | null
    bytes: number | null
    contentType: string | null
    overwritten: boolean
    skippedReason: string | null
}

export type ApplyResponse = {
    item: MetadataItem
    appliedFields: EditableField[]
    skippedFields: Array<{ field: EditableField; reason: string }>
    artwork: ArtworkResult | null
}

export type ValueListResponse = {
    field: MergeableField
    values: Array<{ value: string; count: number }>
    distinctValues: number
    truncated: boolean
}

export type DuplicateGroup = {
    field: MergeableField
    suggestedTarget: string
    confidence: "high" | "medium" | "low"
    score: number
    totalItems: number
    members: Array<{ value: string; count: number }>
    rationale: string
    cleanupOnly: boolean
}

export type DuplicateResponse = {
    field: MergeableField
    threshold: number
    groups: DuplicateGroup[]
    scannedValues: number
}

export type MergeResponse = {
    field: MergeableField
    sources: string[]
    target: string
    updatedItems: number
    affectedItemIds: string[]
    legacy: Array<{
        table: string
        renamed: number
        repointed: number
        deleted: number
        skippedReason: string | null
    }>
}

export type FetchProposalStatus = "ready" | "no-code" | "not-found" | "failed"

export type FetchProposal = {
    itemId: string
    filename: string
    relativePath: string
    inferredCodes: CodeCandidate[]
    chosenCode: string | null
    codeSource: "existing" | "inferred" | null
    itemMissingFields: MissingField[]
    existingCode: string | null
    status: FetchProposalStatus
    candidate: LookupCandidate | null
    candidates: LookupCandidate[]
    applied: boolean
    error: string | null
}

export type FetchJob = {
    jobId: string
    status: "idle" | "queued" | "running" | "completed" | "failed" | "cancelled"
    missingField: MissingField
    totalItems: number
    remainingItems: number
    processedItems: number
    readyCount: number
    notFoundCount: number
    failedCount: number
    skippedCount: number
    appliedCount: number
    minConfidence: number
    includeUnavailable: boolean
    includeExcluded: boolean
    startedAt: string | null
    finishedAt: string | null
    currentItem: string | null
    error: string | null
    proposals: FetchProposal[]
}

export type FetchApplyResponse = {
    applied: Array<{
        itemId: string
        provider: string
        appliedFields: EditableField[]
        artwork: ArtworkResult | null
    }>
    skipped: Array<{ itemId: string; reason: string }>
    job: FetchJob
}

/**
 * The one-click jobs the browse tab runs over a selection. "artwork" only
 * downloads covers; "metadata" fills the empty fields too.
 */
export type SelectionOperation = "artwork" | "metadata"

export type SelectionResultStatus =
    | "saved"
    | "skipped"
    | "already-has"
    | "no-code"
    | "not-found"
    | "failed"

export type SelectionResult = {
    itemId: string
    filename: string
    relativePath: string
    status: SelectionResultStatus
    code: string | null
    appliedFields: EditableField[]
    artworkPath: string | null
    detail: string
}

export type SelectionJob = {
    jobId: string
    status: "idle" | "queued" | "running" | "completed" | "failed" | "cancelled"
    operation: SelectionOperation
    totalItems: number
    processedItems: number
    savedCount: number
    skippedCount: number
    noCodeCount: number
    notFoundCount: number
    failedCount: number
    overwriteExisting: boolean
    minConfidence: number
    startedAt: string | null
    finishedAt: string | null
    currentItem: string | null
    error: string | null
    results: SelectionResult[]
}

export type ExcludeResponse = {
    updatedItems: number
    affectedItemIds: string[]
}

export type BulkActionResponse = {
    updatedItems: number
    affectedItemIds: string[]
    skipped: Array<{ itemId: string; reason: string }>
}

export type EditorSummary = {
    missing: Record<MissingField, number>
    totalItems: number
    availableItems: number
    manuallyEditedItems: number
    excludedItems: number
    possibleNonJavItems: number
    javMissingArtworkItems: number
    providers: RateLimitProvider[]
    mergeValueCounts: Record<MergeableField, number>
    recentChanges: Array<{
        id: string
        itemId: string | null
        field: string
        action: string
        oldValue: string | null
        newValue: string | null
        source: string | null
        createdAt: string
    }>
}

export type MetadataDraft = {
    title: string
    code: string
    studio: string
    actresses: string[]
    tags: string[]
    plot: string
    year: string
    runtimeMinutes: string
}

/**
 * A filter the counts section wants the browse tab to show. `key` changes on
 * every click so the same stat can be pressed twice to refresh.
 */
export type BrowseRequest = {
    key: number
    missing: MissingField[]
    missingMode?: "any" | "all"
    excluded?: "hide" | "only" | "include"
    possibleNonJav?: boolean
    includeUnavailable?: boolean
}

export const MISSING_FIELD_LABELS: Record<MissingField, string> = {
    code: "Code",
    title: "Title",
    actress: "Actress",
    studio: "Studio",
    year: "Year",
    runtime: "Runtime",
    plot: "Plot",
    thumbnail: "Artwork",
}

/** "45s" / "12 min" / "1.5 h", for showing how long a batch will take. */
export const formatWait = (ms: number) => {
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) {
        return `${seconds}s`
    }

    const minutes = Math.round(seconds / 60)
    if (minutes < 60) {
        return `${minutes} min`
    }

    const hours = minutes / 60
    return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`
}

/**
 * How long a batch of `items` will take at the current pace.
 *
 * The range matters: the fast end is "the first source answers", the slow end is
 * "every enabled source is asked". Both are honest, so the UI shows both.
 */
export const estimateBatchWait = (overview: RateLimitOverview | null, items: number) => {
    if (!overview || items <= 0 || !overview.perCodeMsBest) {
        return null
    }

    return {
        bestMs: overview.perCodeMsBest * items,
        worstMs: overview.perCodeMsWorst * items,
        label: `${formatWait(overview.perCodeMsBest * items)} to ${formatWait(
            overview.perCodeMsWorst * items
        )}`,
    }
}

export const MISSING_FIELD_ORDER: MissingField[] = [
    "code",
    "title",
    "actress",
    "studio",
    "year",
    "runtime",
    "plot",
    "thumbnail",
]

export const EDITABLE_FIELD_LABELS: Record<EditableField, string> = {
    title: "Title",
    code: "Code",
    artwork: "Artwork",
    studio: "Studio",
    actresses: "Actresses",
    tags: "Tags",
    plot: "Plot",
    year: "Year",
    runtimeMinutes: "Runtime",
}

export const EDITABLE_FIELD_ORDER: EditableField[] = [
    "title",
    "code",
    "artwork",
    "studio",
    "actresses",
    "tags",
    "plot",
    "year",
    "runtimeMinutes",
]

export const MERGEABLE_FIELD_LABELS: Record<MergeableField, string> = {
    actress: "Actresses",
    tag: "Tags",
    studio: "Studios",
}

/**
 * A lookup candidate turned into the editable shape, used both to prefill the
 * review panel and to describe what a fetch would write.
 */
export const candidateToDraft = (candidate: LookupCandidate): MetadataDraft => ({
    title: candidate.title ?? "",
    code: candidate.code ?? "",
    studio: candidate.studio ?? "",
    actresses: candidate.actresses,
    tags: candidate.tags,
    plot: candidate.plot ?? "",
    year: candidate.year === null ? "" : String(candidate.year),
    runtimeMinutes:
        candidate.runtimeMinutes === null ? "" : String(candidate.runtimeMinutes),
})

export const itemToDraft = (item: MetadataItem): MetadataDraft => ({
    title: item.title ?? "",
    code: item.code ?? "",
    studio: item.studio ?? "",
    actresses: item.actresses,
    tags: item.tags,
    plot: item.plot ?? "",
    year: item.year === null ? "" : String(item.year),
    runtimeMinutes:
        item.runtimeMinutes === null ? "" : String(item.runtimeMinutes),
})

export const isDraftEmpty = (draft: MetadataDraft, field: EditableField) => {
    // Artwork is a file, not a draft value, so it is never "empty" here.
    if (field === "artwork") {
        return false
    }

    const value = draft[field]

    if (Array.isArray(value)) {
        return value.length === 0
    }

    return !String(value ?? "").trim()
}
