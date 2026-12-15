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

export type SearchParams = {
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
    sort?: SearchSort
    limit?: number
    offset?: number
}

export type SearchResponse = {
    items: LibraryItem[]
    total: number
    limit: number
    offset: number
}

export type SearchSort = "relevance" | "title" | "year" | "runtime" | "recent"

export type ConfiguredRoot = {
    id: string
    path: string
}

export type RootsResponse = {
    roots: ConfiguredRoot[]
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

export type LibraryStats = {
    totalItems: number
    availableItems: number
    missingMetadataItems: number
}

export type LibrarySuggestion = {
    value: string
    kind: "title" | "code" | "actress" | "tag" | "studio"
}

export type SuggestionsResponse = {
    suggestions: LibrarySuggestion[]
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

export type SearchPreset = {
    id: string
    name: string
    params: SearchParams
    createdAt: string
    updatedAt: string
}

export type SearchPresetsResponse = {
    presets: SearchPreset[]
}

export type NaturalLanguageSearchResponse = {
    parsed: SearchParams
    aiUsed: boolean
    interpretation: string
    warning: string | null
    result: SearchResponse
}

export type BackendStatusResponse = {
    backend: {
        available: boolean
        message: string
    }
    ai: {
        provider: "ollama" | "openrouter" | "deepseek"
        configured: boolean
        available: boolean
        model: string | null
        url: string | null
        message: string
    }
}
