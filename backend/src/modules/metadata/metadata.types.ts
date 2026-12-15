import { CodeCandidate } from "./metadata.codes"

/**
 * Fields a person can edit by hand. Names match the LibraryItem shape so the
 * frontend can post back only the keys it actually touched.
 */
export type EditableMetadataField =
    | "title"
    | "code"
    | "studio"
    | "actresses"
    | "tags"
    | "plot"
    | "year"
    | "runtimeMinutes"
    /** Not a text field: downloads the provider's cover image next to the video. */
    | "artwork"

/**
 * Browse filters. These describe what is absent from a row rather than which
 * column to show, which is what "files that are missing metadata" needs.
 */
export type MetadataMissingField =
    | "code"
    | "title"
    | "actress"
    | "studio"
    | "year"
    | "runtime"
    | "plot"
    | "thumbnail"

/** Fields that hold repeatable values, and therefore can be merged. */
export type MergeableMetadataField = "actress" | "tag" | "studio"

export type MetadataEditorItem = {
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
    /** Marked as "not a JAV video"; hidden from searches and bulk operations. */
    isExcluded: boolean
    excludedReason: string | null
    missingFields: MetadataMissingField[]
    inferredCodes: CodeCandidate[]
}

export type MetadataItemQuery = {
    q?: string
    missing?: MetadataMissingField[]
    missingMode?: "any" | "all"
    status?: "all" | "missing" | "partial"
    sort?: "recent" | "title" | "year" | "code" | "incomplete" | "edited"
    limit?: number
    offset?: number
    includeUnavailable?: boolean
    /**
     * "hide" (default) leaves non-JAV videos out of the list, "only" shows just
     * them, "include" shows both.
     */
    excluded?: "hide" | "only" | "include"
    /** Items with no code and no confident guess: the likely non-JAV imports. */
    possibleNonJav?: boolean
}

export type MetadataMissingSummary = Record<MetadataMissingField, number>

export type MetadataItemListResult = {
    items: MetadataEditorItem[]
    total: number
    limit: number
    offset: number
    librarySummary: {
        missing: MetadataMissingSummary
        totalItems: number
        availableItems: number
        manuallyEditedItems: number
        excludedItems: number
        possibleNonJavItems: number
    }
}

export type MetadataUpdateInput = {
    title?: string | null
    code?: string | null
    studio?: string | null
    actresses?: string[]
    tags?: string[]
    plot?: string | null
    year?: number | null
    runtimeMinutes?: number | null
}

export type MetadataUpdateResult = {
    item: MetadataEditorItem
    changedFields: EditableMetadataField[]
}

export type MetadataValueCount = {
    value: string
    count: number
}

export type MetadataValueListResult = {
    field: MergeableMetadataField
    values: MetadataValueCount[]
    distinctValues: number
    truncated: boolean
}

export type MetadataMergeInput = {
    field: MergeableMetadataField
    sources: string[]
    target: string
    includeLegacy?: boolean
    includeExcluded?: boolean
}

export type MetadataMergeLegacyResult = {
    table: string
    renamed: number
    repointed: number
    deleted: number
    skippedReason: string | null
}

export type MetadataMergeResult = {
    field: MergeableMetadataField
    sources: string[]
    target: string
    updatedItems: number
    affectedItemIds: string[]
    legacy: MetadataMergeLegacyResult[]
}

export type MetadataDuplicateGroup = {
    field: MergeableMetadataField
    suggestedTarget: string
    confidence: "high" | "medium" | "low"
    score: number
    totalItems: number
    members: MetadataValueCount[]
    rationale: string
    /** True when this is a tidy-up of one value rather than a merge of several. */
    cleanupOnly: boolean
}

export type MetadataDuplicateResult = {
    field: MergeableMetadataField
    threshold: number
    groups: MetadataDuplicateGroup[]
    scannedValues: number
}

export type MetadataLookupCandidate = {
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

export type MetadataLookupProviderError = {
    provider: string
    providerLabel: string
    message: string
    /** "rate-limited" means this source is paused and was skipped on purpose. */
    kind?: "rate-limited" | "error"
    /** When a cooling-down source is expected back, as epoch millis. */
    resumesAt?: number | null
}

export type MetadataLookupResult = {
    code: string
    itemId: string | null
    candidates: MetadataLookupCandidate[]
    errors: MetadataLookupProviderError[]
}

export type MetadataArtworkResult = {
    saved: boolean
    path: string | null
    bytes: number | null
    contentType: string | null
    overwritten: boolean
    skippedReason: string | null
}

export type MetadataProviderStatus = {
    id: string
    label: string
    enabled: boolean
    baseUrl: string
    /** Requests one successful lookup costs, used for the wait estimate. */
    callsPerLookup?: number
    /** The configured gap between requests to this source. */
    minIntervalMs?: number | null
    /** The gap in force right now (temporary fast mode divides it). */
    effectiveIntervalMs?: number | null
    /** Set while the source is held back after a 403/429. */
    coolingDownUntil?: number | null
    blockReason?: string | null
    lastStatus?: number | null
    requestCount?: number
}

export type MetadataFetchProposalStatus =
    | "ready"
    | "no-code"
    | "not-found"
    | "failed"

export type MetadataFetchProposal = {
    itemId: string
    filename: string
    relativePath: string
    inferredCodes: CodeCandidate[]
    chosenCode: string | null
    /** Where the code came from: the row itself, or a guess at its file name. */
    codeSource: "existing" | "inferred" | null
    /** What the file is still missing, so the UI can warn before overwriting. */
    itemMissingFields: MetadataMissingField[]
    existingCode: string | null
    status: MetadataFetchProposalStatus
    candidate: MetadataLookupCandidate | null
    /** Every answer for the code, so artwork can come from a source that has it. */
    candidates: MetadataLookupCandidate[]
    applied: boolean
    error: string | null
}

export type MetadataFetchJobStatus = {
    jobId: string
    status: "idle" | "queued" | "running" | "completed" | "failed" | "cancelled"
    missingField: MetadataMissingField
    totalItems: number
    /** Items still missing the field once this batch has been processed. */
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
    proposals: MetadataFetchProposal[]
}

export type MetadataFetchStartInput = {
    missingField?: MetadataMissingField
    /** Ignore the limit and process every matching file. */
    all?: boolean
    limit?: number
    minConfidence?: number
    includeUnavailable?: boolean
    includeExcluded?: boolean
}

/**
 * One reviewed proposal. `fields` overrides individual provider values (what the
 * user typed in the review panel) and `applyFields` narrows which fields get
 * written for this item.
 */
export type MetadataFetchApplyItem = {
    itemId: string
    candidate?: MetadataLookupCandidate
    /** Other provider answers, used when the chosen one has no cover image. */
    alternativeCandidates?: MetadataLookupCandidate[]
    fields?: MetadataUpdateInput
    applyFields?: EditableMetadataField[]
}

export type MetadataFetchApplyInput = {
    itemIds?: string[]
    items?: MetadataFetchApplyItem[]
    alternativeCandidates?: MetadataLookupCandidate[]
    overwriteExisting?: boolean
    applyFields?: EditableMetadataField[]
}

export type MetadataExcludeInput = {
    itemIds: string[]
    excluded: boolean
    reason?: string
}

export type MetadataBulkActionInput = {
    itemIds?: string[]
    /** Apply to every file that is missing a code instead of a selection. */
    all?: boolean
    minConfidence?: number
    overwriteExisting?: boolean
}

export type MetadataBulkActionResult = {
    updatedItems: number
    affectedItemIds: string[]
    skipped: Array<{ itemId: string; reason: string }>
}

/* ------------------------------------------------------------------ *
 * Selection job: run a fetch over a hand-picked set of rows
 * ------------------------------------------------------------------ */

/**
 * The two one-click jobs the browse tab can run over a selection.
 * "artwork" only downloads covers; "metadata" fills the fields too.
 */
export type MetadataSelectionOperation = "artwork" | "metadata"

export type MetadataSelectionResultStatus =
    /** Something was written: a cover, fields, or both. */
    | "saved"
    /** Nothing was written on purpose (already present, or no values returned). */
    | "skipped"
    /** The file already has the field and overwrite was off. */
    | "already-has"
    /** No stored code and no convincing guess in the name or title. */
    | "no-code"
    /** The code was looked up but no provider had the requested data. */
    | "not-found"
    /** The lookup or download threw. */
    | "failed"

export type MetadataSelectionResult = {
    itemId: string
    filename: string
    relativePath: string
    status: MetadataSelectionResultStatus
    code: string | null
    /** Which fields a metadata run wrote. Artwork is reported separately. */
    appliedFields: EditableMetadataField[]
    artworkPath: string | null
    detail: string
}

export type MetadataSelectionJobStatus = {
    jobId: string
    status: "idle" | "queued" | "running" | "completed" | "failed" | "cancelled"
    operation: MetadataSelectionOperation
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
    results: MetadataSelectionResult[]
}

export type MetadataSelectionJobInput = {
    itemIds: string[]
    operation: MetadataSelectionOperation
    overwriteExisting?: boolean
    minConfidence?: number
    /** Which fields a "metadata" run may write. Defaults to every field. */
    applyFields?: EditableMetadataField[]
}

export type MetadataEditorSummary = {
    missing: MetadataMissingSummary
    totalItems: number
    availableItems: number
    manuallyEditedItems: number
    excludedItems: number
    possibleNonJavItems: number
    /** Items with a code whose artwork is still missing: the easy artwork win. */
    javMissingArtworkItems: number
    providers: MetadataProviderStatus[]
    mergeValueCounts: Record<MergeableMetadataField, number>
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
