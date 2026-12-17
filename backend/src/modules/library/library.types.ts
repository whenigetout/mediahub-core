export type LibrarySearchParams = {
    all?: boolean
    q?: string
    alternatives?: string[]
    actress?: string
    tag?: string
    includeTags?: string[]
    excludeTags?: string[]
    studio?: string
    code?: string
    metadataStatus?: string
    yearFrom?: number
    yearTo?: number
    sort?: "relevance" | "title" | "year" | "runtime" | "recent"
    limit?: number
    offset?: number
    /** Off by default: videos marked as "not a JAV video" stay out of results. */
    includeExcluded?: boolean
}

export type LibraryItem = {
    id: string
    videoPath: string
    rootPath: string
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
    isAvailable: boolean
    fileSize: number | null
    modifiedAt: number | null
    lastScannedAt: string
}

export type LibrarySearchResult = {
    items: LibraryItem[]
    total: number
    limit: number
    offset: number
}

export type ScanRequest = {
    roots?: string[]
}

export type ScanSummary = {
    roots: string[]
    indexedCount: number
    unavailableCount: number
    skippedRoots: Array<{
        root: string
        reason: string
    }>
}

export type LibrarySuggestion = {
    value: string
    kind: "title" | "code" | "actress" | "tag" | "studio"
}

export type SearchPreset = {
    id: string
    name: string
    params: LibrarySearchParams
    createdAt: string
    updatedAt: string
}

export type CreateSearchPresetInput = {
    name: string
    params: LibrarySearchParams
}

export type NaturalLanguageSearchResponse = {
    parsed: LibrarySearchParams
    aiUsed: boolean
    interpretation: string
    warning: string | null
    result: LibrarySearchResult
}

export type AiSearchStatus = {
    provider: "ollama" | "openrouter" | "deepseek"
    configured: boolean
    available: boolean
    model: string | null
    url: string | null
    message: string
}

export type LibraryScanJobStatus = {
    jobId: string
    status: "idle" | "queued" | "running" | "completed" | "failed"
    roots: string[]
    totalFiles: number
    processedFiles: number
    currentPath: string | null
    startedAt: string | null
    finishedAt: string | null
    error: string | null
    summary: ScanSummary | null
}

export type ConfiguredLibraryRoot = {
    id: string
    path: string
}

export type LibraryStats = {
    totalItems: number
    availableItems: number
    missingMetadataItems: number
    excludedItems: number
}

export type ParsedNfo = {
    title: string | null
    plot: string | null
    year: number | null
    runtimeMinutes: number | null
    studio: string | null
    code: string | null
    actresses: string[]
    tags: string[]
}

export type EnrichedMetadata = {
    code: string | null
    title: string | null
    studio: string | null
    runtimeMinutes: number | null
    year: number | null
    actresses: string[]
    tags: string[]
}

export type ScanCandidate = {
    rootPath: string
    relativePath: string
    videoPath: string
    filename: string
    nfoPath: string | null
    thumbnailPath: string | null
    fileSize: number
    modifiedAt: number
    parsedNfo: ParsedNfo | null
    enrichedMetadata: EnrichedMetadata | null
}
