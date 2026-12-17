import { FastifyInstance } from "fastify"
import { randomUUID } from "crypto"
import { downloadArtworkForItem } from "./metadata.artwork"
import { normalizeCode } from "./metadata.codes"
import {
    getMetadataRateLimitOverview,
    getProviderStatuses,
    lookupMetadataByCode,
    ProviderLookupOutcome,
} from "./metadata.providers"
import { startBoost, stopBoost } from "./metadata.ratelimit"
import {
    countItemsForFetch,
    getEditorItem,
    getMissingMetadataSummary,
    getRecentChanges,
    invalidateCodeKnowledge,
    listEditorItems,
    listItemsForFetch,
    listMergeableValues,
    listValueCounts,
    mergeFieldValues,
    readCachedCandidate,
    setItemsExcluded,
    updateItemMetadata,
    writeCachedCandidate,
} from "./metadata.repository"
import { buildDuplicateClusters } from "./metadata.similarity"
import {
    EditableMetadataField,
    MergeableMetadataField,
    MetadataDuplicateGroup,
    MetadataEditorItem,
    MetadataEditorSummary,
    MetadataArtworkResult,
    MetadataBulkActionInput,
    MetadataBulkActionResult,
    MetadataFetchApplyInput,
    MetadataFetchJobStatus,
    MetadataFetchProposal,
    MetadataFetchStartInput,
    MetadataItemQuery,
    MetadataLookupCandidate,
    MetadataLookupResult,
    MetadataMergeInput,
    MetadataMergeResult,
    MetadataMissingField,
    MetadataSelectionJobInput,
    MetadataSelectionJobStatus,
    MetadataSelectionResult,
    MetadataUpdateInput,
    MetadataValueListResult,
} from "./metadata.types"

const CACHE_MAX_AGE_DAYS = 30
const DEFAULT_MIN_CONFIDENCE = 0.35

/**
 * Cover-reliable sources first.
 *
 * r18.dev has the best text but frequently no jacket image, so an artwork run
 * that starts there pays a request for nothing. These two always carry a cover,
 * which makes an artwork lookup a single request in the common case.
 */
const ARTWORK_PROVIDER_PREFERENCE = ["javbus", "jav321", "javdb", "r18dev"]

/* ------------------------------------------------------------------ *
 * Summary, browsing, editing
 * ------------------------------------------------------------------ */

export const fetchEditorSummary = (fastify: FastifyInstance): MetadataEditorSummary => {
    const summary = getMissingMetadataSummary(fastify)

    return {
        missing: summary.missing,
        totalItems: summary.totalItems,
        availableItems: summary.availableItems,
        manuallyEditedItems: summary.manuallyEditedItems,
        excludedItems: summary.excludedItems,
        possibleNonJavItems: summary.possibleNonJavItems,
        javMissingArtworkItems: summary.javMissingArtworkItems,
        providers: getProviderStatuses(),
        mergeValueCounts: {
            actress: listValueCounts(fastify, "actress").length,
            tag: listValueCounts(fastify, "tag").length,
            studio: listValueCounts(fastify, "studio").length,
        },
        recentChanges: getRecentChanges(fastify, 25),
    }
}

export const fetchEditorItems = (
    fastify: FastifyInstance,
    query: MetadataItemQuery
) => listEditorItems(fastify, query)

export const fetchEditorItem = (fastify: FastifyInstance, itemId: string) =>
    getEditorItem(fastify, itemId)

export const saveEditorItem = (
    fastify: FastifyInstance,
    itemId: string,
    input: MetadataUpdateInput
) => {
    const item = updateItemMetadata(fastify, itemId, input, {
        source: "manual",
        action: "update",
    })
    invalidateDuplicateCache()
    return item
}

export const fetchMergeableValues = (
    fastify: FastifyInstance,
    field: MergeableMetadataField,
    options: { q?: string; limit?: number }
): MetadataValueListResult => {
    const result = listMergeableValues(fastify, field, options)
    return {
        field,
        values: result.values,
        distinctValues: result.distinctValues,
        truncated: result.truncated,
    }
}

type DuplicateCacheEntry = {
    key: string
    result: {
        field: MergeableMetadataField
        threshold: number
        groups: MetadataDuplicateGroup[]
        scannedValues: number
    }
    builtAt: number
}

// Clustering every actress name is the expensive part of this screen, and the
// result only changes when metadata changes, so it is cached briefly.
const DUPLICATE_CACHE_TTL_MS = 60_000
let duplicateCache: DuplicateCacheEntry | null = null

export const invalidateDuplicateCache = () => {
    duplicateCache = null
}

export const findDuplicateValues = (
    fastify: FastifyInstance,
    field: MergeableMetadataField,
    options: { threshold?: number; limit?: number }
) => {
    const threshold = options.threshold ?? 0.86
    const limit = options.limit ?? 40
    const cacheKey = `${field}:${threshold}:${limit}`

    if (
        duplicateCache &&
        duplicateCache.key === cacheKey &&
        Date.now() - duplicateCache.builtAt < DUPLICATE_CACHE_TTL_MS
    ) {
        return duplicateCache.result
    }

    const values = listValueCounts(fastify, field)
    const clusters = buildDuplicateClusters(values, {
        threshold,
        maxGroups: limit,
        // Actresses are people, so near-miss spellings are meaningful. Tags and
        // studios are labels: there, only exact word matches are safe.
        profile: field === "actress" ? "person" : "label",
    })

    const groups: MetadataDuplicateGroup[] = clusters.map((cluster) => ({
        field,
        suggestedTarget: cluster.suggestedTarget,
        confidence: cluster.confidence,
        score: cluster.score,
        totalItems: cluster.totalItems,
        members: cluster.members,
        rationale: cluster.rationale,
        cleanupOnly: cluster.cleanupOnly,
    }))

    const result = {
        field,
        threshold,
        groups,
        scannedValues: values.length,
    }

    duplicateCache = { key: cacheKey, result, builtAt: Date.now() }
    return result
}

export const runMerge = (
    fastify: FastifyInstance,
    input: MetadataMergeInput
): MetadataMergeResult => {
    const result = mergeFieldValues(fastify, input)
    invalidateCodeKnowledge()
    invalidateDuplicateCache()

    return {
        field: input.field,
        sources: input.sources,
        target: input.target,
        updatedItems: result.updatedItems,
        affectedItemIds: result.affectedItemIds,
        legacy: result.legacy,
    }
}

/* ------------------------------------------------------------------ *
 * External lookups
 * ------------------------------------------------------------------ */

/**
 * Looks a code up, preferring a cached provider payload over a network call.
 * Cached and freshly fetched candidates keep the configured provider order so
 * the most trusted source stays first in the list.
 */
const lookupWithCache = async (
    fastify: FastifyInstance,
    code: string,
    options?: {
        providers?: string[]
        refresh?: boolean
        /**
         * Batch mode: stop once a source already has what the caller needs.
         * A cached answer satisfies this without any network request at all.
         */
        stopWhen?: (candidate: MetadataLookupCandidate) => boolean
        preferredOrder?: string[]
    }
): Promise<ProviderLookupOutcome> => {
    const normalized = normalizeCode(code)
    const statuses = getProviderStatuses()
    const requested = options?.providers?.length
        ? options.providers.map((provider) => provider.toLowerCase())
        : null

    const enabled = statuses.filter(
        (status) => status.enabled && (!requested || requested.includes(status.id))
    )

    const cached: MetadataLookupCandidate[] = []
    const providersNeedingNetwork: string[] = []

    for (const provider of enabled) {
        const hit = options?.refresh
            ? null
            : readCachedCandidate(fastify, normalized, provider.id, CACHE_MAX_AGE_DAYS)

        if (hit) {
            cached.push(hit)
        } else {
            providersNeedingNetwork.push(provider.id)
        }
    }

    const order = new Map(statuses.map((status, index) => [status.id, index]))
    const sortCandidates = (candidates: MetadataLookupCandidate[]) =>
        [...candidates].sort(
            (left, right) =>
                (order.get(left.provider) ?? 99) - (order.get(right.provider) ?? 99)
        )

    // A provider cache hit that already satisfies the request is enough; there
    // is no reason to spend a network request to confirm it.
    if (options?.stopWhen && cached.some(options.stopWhen)) {
        return { candidates: sortCandidates(cached), errors: [] }
    }

    const fetched = providersNeedingNetwork.length
        ? await lookupMetadataByCode(normalized, {
              providers: providersNeedingNetwork,
              onCandidate: (candidate) => writeCachedCandidate(fastify, candidate),
              stopWhen: options?.stopWhen,
              preferredOrder: options?.preferredOrder,
          })
        : { candidates: [], errors: [] }

    const candidates = sortCandidates([...cached, ...fetched.candidates])

    return { candidates, errors: fetched.errors }
}

export const lookupMetadata = async (
    fastify: FastifyInstance,
    input: { itemId?: string; code?: string; providers?: string[]; refresh?: boolean }
): Promise<MetadataLookupResult> => {
    const item = input.itemId ? getEditorItem(fastify, input.itemId) : null
    const explicitCode = input.code?.trim()

    const code = explicitCode
        ? normalizeCode(explicitCode)
        : item?.code?.trim()
          ? normalizeCode(item.code)
          : item?.inferredCodes[0]?.code ?? ""

    if (!code) {
        return {
            code: "",
            itemId: item?.id ?? null,
            candidates: [],
            errors: [
                {
                    provider: "local",
                    providerLabel: "Local inference",
                    message:
                        "No product code could be inferred from the file name or title. Type a code and search again.",
                },
            ],
        }
    }

    const outcome = await lookupWithCache(fastify, code, {
        providers: input.providers,
        refresh: input.refresh,
    })

    const errors = [...outcome.errors]
    if (!outcome.candidates.length && !errors.length) {
        errors.push({
            provider: "lookup",
            providerLabel: "All providers",
            message: `No provider returned metadata for ${code}.`,
        })
    }

    return {
        code,
        itemId: item?.id ?? null,
        candidates: outcome.candidates,
        errors,
    }
}

const candidateToFields = (
    candidate: MetadataLookupCandidate
): MetadataUpdateInput => ({
    code: candidate.code,
    title: candidate.title,
    studio: candidate.studio,
    actresses: candidate.actresses,
    tags: candidate.tags,
    plot: candidate.plot,
    year: candidate.year,
    runtimeMinutes: candidate.runtimeMinutes,
})

/**
 * Artwork is not a text field: it is a downloaded file. This is the one place
 * that decides whether a candidate's cover should be written.
 *
 * With an explicit field list the person's choice wins. Without one, a fetch
 * fills blanks only, which for artwork means "only when there is no artwork yet".
 */
const shouldApplyArtwork = (
    item: MetadataEditorItem,
    applyFields: EditableMetadataField[] | undefined,
    overwriteExisting: boolean | undefined
) => {
    if (applyFields) {
        return applyFields.includes("artwork")
    }

    return Boolean(overwriteExisting) || !item.thumbnailPath
}

const hasCover = (candidate: MetadataLookupCandidate | null | undefined) =>
    Boolean(candidate?.coverUrl?.trim())

/**
 * Picks the source to download artwork from.
 *
 * Providers cover different things: r18.dev has the best titles and romanised
 * cast but often no cover image, while JavDB and JavBus always have one. So
 * artwork comes from whichever answer actually carries a cover, even when that
 * is not the answer supplying the text fields.
 */
const pickArtworkCandidate = (
    chosen: MetadataLookupCandidate,
    alternatives: MetadataLookupCandidate[]
): MetadataLookupCandidate | null => {
    if (hasCover(chosen)) {
        return chosen
    }

    return alternatives.find((candidate) => hasCover(candidate)) ?? null
}

/**
 * Which answer best fills the field the person asked for. Asking for artwork
 * should not select a source that has none, and so on for every other field.
 */
const candidateHasField = (
    missingField: MetadataMissingField,
    candidate: MetadataLookupCandidate
) => {
    switch (missingField) {
        case "thumbnail":
            return hasCover(candidate)
        case "plot":
            return Boolean(candidate.plot?.trim())
        case "actress":
            return candidate.actresses.length > 0
        case "studio":
            return Boolean(candidate.studio?.trim())
        case "year":
            return candidate.year !== null
        case "runtime":
            return candidate.runtimeMinutes !== null
        case "title":
            return Boolean(candidate.title?.trim())
        case "code":
        default:
            return candidate.fieldsFound.length > 0
    }
}

const preferredCandidateFor = (
    missingField: MetadataMissingField,
    candidates: MetadataLookupCandidate[]
): MetadataLookupCandidate | null => {
    if (!candidates.length) {
        return null
    }

    return (
        candidates.find((candidate) => candidateHasField(missingField, candidate)) ??
        candidates[0]
    )
}

const FIELD_IS_EMPTY: Record<
    EditableMetadataField,
    (item: MetadataEditorItem) => boolean
> = {
    title: (item) => !item.title,
    code: (item) => !item.code,
    studio: (item) => !item.studio,
    actresses: (item) => !item.actresses.length,
    tags: (item) => !item.tags.length,
    plot: (item) => !item.plot,
    year: (item) => !item.year,
    runtimeMinutes: (item) => !item.runtimeMinutes,
    artwork: (item) => !item.thumbnailPath,
}

/** The text fields a lookup can fill. Artwork is handled separately. */
type TextField = keyof MetadataUpdateInput

const isFieldEmptyInCandidate = (fields: MetadataUpdateInput, field: TextField) => {
    const value = fields[field]
    if (value === null || value === undefined) {
        return true
    }

    if (Array.isArray(value)) {
        return value.length === 0
    }

    if (typeof value === "string") {
        return !value.trim()
    }

    return false
}

/**
 * Decides which of the fetched values to write.
 *
 * By default a fetch only fills blanks: an existing title or actress list is not
 * touched unless overwriteExisting is set. This is what makes the batch flow safe
 * to run over a whole library. `requestedFields` lets the UI apply a subset.
 */
const filterFieldsForItem = (
    fields: MetadataUpdateInput,
    item: MetadataEditorItem,
    options?: { overwriteExisting?: boolean; requestedFields?: EditableMetadataField[] }
) => {
    const applied: MetadataUpdateInput = {}
    const appliedFields: EditableMetadataField[] = []
    const skippedFields: Array<{ field: EditableMetadataField; reason: string }> = []

    const allFields = Object.keys(fields) as TextField[]

    for (const field of allFields) {
        if (
            options?.requestedFields?.length &&
            !options.requestedFields.includes(field as EditableMetadataField)
        ) {
            continue
        }

        if (isFieldEmptyInCandidate(fields, field)) {
            skippedFields.push({ field, reason: "no value was returned by the provider" })
            continue
        }

        if (!options?.overwriteExisting && !FIELD_IS_EMPTY[field](item)) {
            skippedFields.push({ field, reason: "the item already has a value" })
            continue
        }

        applied[field] = fields[field] as never
        appliedFields.push(field as EditableMetadataField)
    }

    return { applied, appliedFields, skippedFields }
}

export const applyLookupCandidate = async (
    fastify: FastifyInstance,
    input: {
        itemId: string
        candidate: MetadataLookupCandidate
        alternativeCandidates?: MetadataLookupCandidate[]
        overwriteExisting?: boolean
        applyFields?: EditableMetadataField[]
        expectedCode?: string
    }
) => {
    const item = getEditorItem(fastify, input.itemId)
    if (!item) {
        return null
    }

    if (input.expectedCode) {
        const code = input.expectedCode.trim().toUpperCase()
        const matches = (value?: string | null) => value?.trim().toUpperCase() === code
        if (!matches(item.code) || !matches(input.candidate.code) ||
            input.alternativeCandidates?.some(candidate => !matches(candidate.code))) return null
        input.applyFields = input.applyFields?.filter(field => field !== "code") ?? []
    }
    const fields = candidateToFields(input.candidate)
    const filtered = filterFieldsForItem(fields, item, {
        overwriteExisting: input.overwriteExisting,
        requestedFields: input.applyFields,
    })

    const wantsArtwork = shouldApplyArtwork(
        item,
        input.applyFields,
        input.overwriteExisting
    )

    if (!filtered.appliedFields.length && !wantsArtwork) {
        return {
            item,
            appliedFields: [],
            skippedFields: filtered.skippedFields,
            artwork: null,
        }
    }

    const updated = filtered.appliedFields.length
        ? updateItemMetadata(fastify, input.itemId, filtered.applied, {
              source: input.candidate.provider,
              action: "fetch",
          })
        : item

    const artworkSource = wantsArtwork
        ? pickArtworkCandidate(input.candidate, input.alternativeCandidates ?? [])
        : null

    const artwork = wantsArtwork
        ? await downloadArtworkForItem(fastify, item, artworkSource?.coverUrl ?? "", {
              overwrite: input.overwriteExisting,
          })
        : null

    invalidateDuplicateCache()

    return {
        item:
            artwork?.saved && updated
                ? // Re-read so the response carries the new artwork path.
                  getEditorItem(fastify, input.itemId) ?? updated
                : updated ?? item,
        appliedFields: filtered.appliedFields,
        skippedFields: filtered.skippedFields,
        artwork,
    }
}

/* ------------------------------------------------------------------ *
 * Batch fetch job
 * ------------------------------------------------------------------ */

const idleFetchJob = (): MetadataFetchJobStatus => ({
    jobId: "idle",
    status: "idle",
    missingField: "code",
    totalItems: 0,
    remainingItems: 0,
    processedItems: 0,
    readyCount: 0,
    notFoundCount: 0,
    failedCount: 0,
    skippedCount: 0,
    appliedCount: 0,
    minConfidence: DEFAULT_MIN_CONFIDENCE,
    includeUnavailable: false,
    includeExcluded: false,
    startedAt: null,
    finishedAt: null,
    currentItem: null,
    error: null,
    proposals: [],
})

let currentFetchJob: MetadataFetchJobStatus = idleFetchJob()
let cancelRequested = false

export const fetchCurrentFetchJob = () => currentFetchJob

export const cancelFetchJob = () => {
    if (currentFetchJob.status === "running" || currentFetchJob.status === "queued") {
        cancelRequested = true
        currentFetchJob = { ...currentFetchJob, currentItem: null }
    }

    return currentFetchJob
}

const summarizeProposals = (proposals: MetadataFetchProposal[]) => ({
    readyCount: proposals.filter((proposal) => proposal.status === "ready").length,
    notFoundCount: proposals.filter((proposal) => proposal.status === "not-found").length,
    failedCount: proposals.filter((proposal) => proposal.status === "failed").length,
    skippedCount: proposals.filter((proposal) => proposal.status === "no-code").length,
})

export const startFetchJob = (
    fastify: FastifyInstance,
    input: MetadataFetchStartInput
): MetadataFetchJobStatus => {
    if (currentFetchJob.status === "running" || currentFetchJob.status === "queued") {
        return currentFetchJob
    }

    const missingField = input.missingField ?? "code"
    const includeUnavailable = Boolean(input.includeUnavailable)
    const includeExcluded = Boolean(input.includeExcluded)
    const minConfidence = input.minConfidence ?? DEFAULT_MIN_CONFIDENCE
    // "all" removes the cap entirely; the job reports progress and can be
    // cancelled, so a whole-library run is safe to start.
    const limit = input.all
        ? 50_000
        : Math.min(Math.max(input.limit ?? 20, 1), 1_000)

    const items = listItemsForFetch(fastify, {
        missingField,
        limit,
        includeUnavailable,
        includeExcluded,
    })

    cancelRequested = false
    currentFetchJob = {
        ...idleFetchJob(),
        jobId: randomUUID(),
        status: "queued",
        missingField,
        totalItems: items.length,
        remainingItems: Math.max(
            countItemsForFetch(fastify, {
                missingField,
                includeUnavailable,
                includeExcluded,
            }) - items.length,
            0
        ),
        minConfidence,
        includeUnavailable,
        includeExcluded,
        startedAt: new Date().toISOString(),
        proposals: [],
    }

    void (async () => {
        currentFetchJob = { ...currentFetchJob, status: "running" }
        const proposals: MetadataFetchProposal[] = []

        try {
            let index = 0
            for (const item of items) {
                if (cancelRequested) {
                    currentFetchJob = {
                        ...currentFetchJob,
                        status: "cancelled",
                        finishedAt: new Date().toISOString(),
                        currentItem: null,
                        ...summarizeProposals(proposals),
                        proposals,
                    }
                    return
                }

                index += 1
                currentFetchJob = {
                    ...currentFetchJob,
                    currentItem: item.filename,
                    processedItems: index - 1,
                }

                const inferred = item.inferredCodes.filter(
                    (candidate) => candidate.confidence >= minConfidence
                )

                // A JAV video is one with a code. Everything else the editor can
                // fetch - artwork, cast, studio, plot - is only looked up for files
                // that already have a code or that suggest one convincingly.
                const existingCode = item.code?.trim() ? normalizeCode(item.code) : null
                const chosenCode = existingCode ?? inferred[0]?.code ?? null
                const codeSource: "existing" | "inferred" | null = existingCode
                    ? "existing"
                    : inferred.length
                      ? "inferred"
                      : null

                if (!chosenCode) {
                    proposals.push({
                        itemId: item.id,
                        filename: item.filename,
                        relativePath: item.relativePath,
                        inferredCodes: item.inferredCodes.slice(0, 5),
                        chosenCode: null,
                        codeSource: null,
                        itemMissingFields: item.missingFields,
                        existingCode: null,
                        status: "no-code",
                        candidate: null,
                        candidates: [],
                        applied: false,
                        error:
                            "No JAV code on this file and none could be inferred from its name. " +
                            "If it is not a JAV video, mark it as such and it will stop appearing here.",
                    })
                    currentFetchJob = {
                        ...currentFetchJob,
                        processedItems: index,
                        ...summarizeProposals(proposals),
                        proposals,
                    }
                    continue
                }

                try {
                    // Stop at the first source that has the field we are after:
                    // asking all four for every file is what gets an IP banned.
                    const outcome = await lookupWithCache(fastify, chosenCode, {
                        stopWhen: (entry) => candidateHasField(missingField, entry),
                        preferredOrder:
                            missingField === "thumbnail"
                                ? ARTWORK_PROVIDER_PREFERENCE
                                : undefined,
                    })
                    const candidate = preferredCandidateFor(
                        missingField,
                        outcome.candidates
                    )

                    proposals.push({
                        itemId: item.id,
                        filename: item.filename,
                        relativePath: item.relativePath,
                        inferredCodes: item.inferredCodes.slice(0, 5),
                        chosenCode,
                        codeSource,
                        itemMissingFields: item.missingFields,
                        existingCode,
                        status: candidate ? "ready" : "not-found",
                        candidate,
                        candidates: outcome.candidates.slice(0, 5),
                        applied: false,
                        error: candidate
                            ? null
                            : outcome.errors.length
                              ? outcome.errors
                                    .map(
                                        (entry) =>
                                            `${entry.providerLabel}: ${entry.message}`
                                    )
                                    .join(" | ")
                              : `No provider returned metadata for ${chosenCode}.`,
                    })
                } catch (error) {
                    proposals.push({
                        itemId: item.id,
                        filename: item.filename,
                        relativePath: item.relativePath,
                        inferredCodes: item.inferredCodes.slice(0, 5),
                        chosenCode,
                        codeSource,
                        itemMissingFields: item.missingFields,
                        existingCode,
                        status: "failed",
                        candidate: null,
                        candidates: [],
                        applied: false,
                        error:
                            error instanceof Error ? error.message : "Lookup failed.",
                    })
                }

                currentFetchJob = {
                    ...currentFetchJob,
                    processedItems: index,
                    ...summarizeProposals(proposals),
                    proposals,
                }
            }

            currentFetchJob = {
                ...currentFetchJob,
                status: "completed",
                finishedAt: new Date().toISOString(),
                currentItem: null,
                processedItems: items.length,
                ...summarizeProposals(proposals),
                proposals,
            }

        } catch (error) {
            currentFetchJob = {
                ...currentFetchJob,
                status: "failed",
                finishedAt: new Date().toISOString(),
                currentItem: null,
                error: error instanceof Error ? error.message : "Fetch job failed.",
                ...summarizeProposals(proposals),
                proposals,
            }
        }
    })()

    return currentFetchJob
}

export const applyFetchResults = async (
    fastify: FastifyInstance,
    input: MetadataFetchApplyInput
) => {
    const job = currentFetchJob
    const overrides = new Map(
        (input.items ?? []).map((entry) => [entry.itemId, entry])
    )
    const requested = input.itemIds?.length
        ? new Set(input.itemIds)
        : new Set(
              job.proposals
                  .filter((proposal) => proposal.status === "ready")
                  .map((proposal) => proposal.itemId)
          )

    const applied: Array<{
        itemId: string
        provider: string
        appliedFields: EditableMetadataField[]
        artwork: MetadataArtworkResult | null
    }> = []
    const skipped: Array<{ itemId: string; reason: string }> = []

    for (const proposal of job.proposals) {
        if (!requested.has(proposal.itemId)) {
            continue
        }

        if (proposal.status !== "ready" || !proposal.candidate) {
            skipped.push({
                itemId: proposal.itemId,
                reason: proposal.error ?? "No candidate metadata was available.",
            })
            continue
        }

        const override = overrides.get(proposal.itemId)
        const candidate = override?.candidate ?? proposal.candidate
        const item = getEditorItem(fastify, proposal.itemId)

        if (!item) {
            skipped.push({ itemId: proposal.itemId, reason: "Item no longer exists." })
            continue
        }

        const fields = { ...candidateToFields(candidate), ...(override?.fields ?? {}) }
        const filtered = filterFieldsForItem(fields, item, {
            overwriteExisting: input.overwriteExisting,
            requestedFields: override?.applyFields ?? input.applyFields,
        })

        const wantsArtwork = shouldApplyArtwork(
            item,
            override?.applyFields ?? input.applyFields,
            input.overwriteExisting
        )
        const artworkSource = wantsArtwork
            ? pickArtworkCandidate(candidate, [
                  ...(override?.alternativeCandidates ?? []),
                  ...(input.alternativeCandidates ?? []),
                  ...proposal.candidates,
              ])
            : null
        const artwork = wantsArtwork
            ? await downloadArtworkForItem(
                  fastify,
                  item,
                  artworkSource?.coverUrl ?? "",
                  { overwrite: input.overwriteExisting }
              )
            : null

        if (!filtered.appliedFields.length && !artwork?.saved) {
            skipped.push({
                itemId: proposal.itemId,
                reason:
                    artwork?.skippedReason ??
                    (filtered.skippedFields.length
                        ? "Everything the provider returned is already present or empty."
                        : "No fields were selected."),
            })
            continue
        }

        if (filtered.appliedFields.length) {
            updateItemMetadata(fastify, proposal.itemId, filtered.applied, {
                source: candidate.provider,
                action: "fetch",
            })
        }

        proposal.applied = true
        applied.push({
            itemId: proposal.itemId,
            provider: candidate.provider,
            appliedFields: filtered.appliedFields,
            artwork,
        })
    }

    currentFetchJob = {
        ...job,
        appliedCount: currentFetchJob.appliedCount + applied.length,
        proposals: job.proposals,
    }

    if (applied.length) {
        invalidateCodeKnowledge()
        invalidateDuplicateCache()
    }

    return { applied, skipped, job: currentFetchJob }
}

/* ------------------------------------------------------------------ *
 * Non-JAV marking, and code suggestions applied in bulk
 * ------------------------------------------------------------------ */

export const setExcludedItems = (
    fastify: FastifyInstance,
    input: { itemIds: string[]; excluded: boolean; reason?: string }
) => {
    const result = setItemsExcluded(fastify, input)
    invalidateDuplicateCache()
    return result
}

/**
 * Writes the inferred product code onto files that do not have one yet.
 *
 * This is the no-network half of the editor: it uses what the file name and
 * title already say, so it is instant and works offline. It is only ever a
 * suggestion - a code is written only when the guess clears the confidence bar.
 */
export const applySuggestedCodes = (
    fastify: FastifyInstance,
    input: MetadataBulkActionInput
): MetadataBulkActionResult => {
    const minConfidence = input.minConfidence ?? DEFAULT_MIN_CONFIDENCE
    const affectedItemIds: string[] = []
    const skipped: Array<{ itemId: string; reason: string }> = []

    const items = input.itemIds?.length
        ? input.itemIds
              .map((itemId) => getEditorItem(fastify, itemId))
              .filter((item): item is MetadataEditorItem => Boolean(item))
        : listItemsForFetch(fastify, {
              missingField: "code",
              limit: input.all ? 50_000 : 500,
          })

    for (const item of items) {
        if (item.isExcluded) {
            skipped.push({ itemId: item.id, reason: "Marked as not a JAV video." })
            continue
        }

        if (item.code?.trim() && !input.overwriteExisting) {
            skipped.push({ itemId: item.id, reason: "Already has a code." })
            continue
        }

        const best = item.inferredCodes.find(
            (candidate) => candidate.confidence >= minConfidence
        )

        if (!best) {
            skipped.push({
                itemId: item.id,
                reason: `No code guess at ${Math.round(minConfidence * 100)}% confidence or better.`,
            })
            continue
        }

        const updated = updateItemMetadata(
            fastify,
            item.id,
            { code: best.code },
            { source: "inference", action: "update" }
        )

        if (updated) {
            affectedItemIds.push(item.id)
        }
    }

    return {
        updatedItems: affectedItemIds.length,
        affectedItemIds,
        skipped,
    }
}

/* ------------------------------------------------------------------ *
 * Selection job: artwork or every missing field, for a hand-picked set
 * ------------------------------------------------------------------ */

/**
 * The fields a "fetch all missing metadata" run may write, in the order the
 * editor shows them. Artwork is included on purpose: a cover is metadata too,
 * and the point of the button is one click that fills whatever is empty.
 */
const SELECTION_FIELDS: EditableMetadataField[] = [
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

const idleSelectionJob = (): MetadataSelectionJobStatus => ({
    jobId: "idle",
    status: "idle",
    operation: "artwork",
    totalItems: 0,
    processedItems: 0,
    savedCount: 0,
    skippedCount: 0,
    noCodeCount: 0,
    notFoundCount: 0,
    failedCount: 0,
    overwriteExisting: false,
    minConfidence: DEFAULT_MIN_CONFIDENCE,
    startedAt: null,
    finishedAt: null,
    currentItem: null,
    error: null,
    results: [],
})

let currentSelectionJob: MetadataSelectionJobStatus = idleSelectionJob()
let cancelSelectionRequested = false

export const fetchCurrentSelectionJob = () => currentSelectionJob

export const cancelSelectionJob = () => {
    if (
        currentSelectionJob.status === "running" ||
        currentSelectionJob.status === "queued"
    ) {
        cancelSelectionRequested = true
    }

    return currentSelectionJob
}

/* ------------------------------------------------------------------ *
 * Request pacing, and the temporary fast mode
 * ------------------------------------------------------------------ */

/** Live pacing state: per-source gaps, cooldowns, and the wait estimate. */
export const fetchRateLimitOverview = () => getMetadataRateLimitOverview()

/**
 * Temporarily shortens the gaps between requests.
 *
 * This is the escape hatch for "I want these twenty files now". It expires on
 * its own, and it deliberately does not cancel a cooldown a site asked for -
 * fast mode raises our own pace, it never ignores a 429.
 */
export const enableFastMode = (input?: { minutes?: number; factor?: number }) => {
    startBoost(input)
    return getMetadataRateLimitOverview()
}

export const disableFastMode = () => {
    stopBoost()
    return getMetadataRateLimitOverview()
}

const summarizeSelection = (results: MetadataSelectionResult[]) => ({
    savedCount: results.filter((entry) => entry.status === "saved").length,
    skippedCount: results.filter(
        (entry) => entry.status === "skipped" || entry.status === "already-has"
    ).length,
    noCodeCount: results.filter((entry) => entry.status === "no-code").length,
    notFoundCount: results.filter((entry) => entry.status === "not-found").length,
    failedCount: results.filter((entry) => entry.status === "failed").length,
})

/**
 * Which answer fills the most of the fields we care about.
 *
 * The batch fetch job picks a source per missing field; "fill everything" has no
 * single field to prefer, so it takes the answer that covers the most. Ties keep
 * provider priority because candidates arrive already ordered.
 */
const bestCandidateForFields = (
    wanted: EditableMetadataField[],
    candidates: MetadataLookupCandidate[]
): MetadataLookupCandidate | null => {
    if (!candidates.length) {
        return null
    }

    const score = (candidate: MetadataLookupCandidate) =>
        wanted.reduce((total, field) => {
            switch (field) {
                case "title":
                    return total + (candidate.title?.trim() ? 1 : 0)
                case "code":
                    return total + (candidate.code?.trim() ? 1 : 0)
                case "studio":
                    return total + (candidate.studio?.trim() ? 1 : 0)
                case "artwork":
                    return total + (hasCover(candidate) ? 1 : 0)
                case "actresses":
                    return total + (candidate.actresses.length ? 1 : 0)
                case "tags":
                    return total + (candidate.tags.length ? 1 : 0)
                case "runtimeMinutes":
                    return total + (candidate.runtimeMinutes !== null ? 1 : 0)
                case "year":
                    return total + (candidate.year !== null ? 1 : 0)
                case "plot":
                    return total + (candidate.plot?.trim() ? 1 : 0)
                default:
                    return total
            }
        }, 0)

    return candidates.reduce(
        (best, candidate) => (score(candidate) > score(best) ? candidate : best),
        candidates[0]
    )
}

/**
 * Runs one of the browse tab's one-click jobs over an explicit set of rows.
 *
 * This is deliberately separate from the whole-library fetch job: the person
 * already picked the files, so there is nothing to review and nothing to stage -
 * the only question is whether existing values may be replaced, and that is the
 * caller's `overwriteExisting`.
 */
export const startSelectionJob = (
    fastify: FastifyInstance,
    input: MetadataSelectionJobInput
): MetadataSelectionJobStatus => {
    if (
        currentSelectionJob.status === "running" ||
        currentSelectionJob.status === "queued"
    ) {
        return currentSelectionJob
    }

    const operation = input.operation === "metadata" ? "metadata" : "artwork"
    const overwriteExisting = Boolean(input.overwriteExisting)
    const minConfidence = input.minConfidence ?? DEFAULT_MIN_CONFIDENCE
    const wantedFields = input.applyFields?.length ? input.applyFields : SELECTION_FIELDS

    // "Enough" for a fill-everything run: a source that already has every field
    // we would write. Until one does, the next source is worth a request.
    const satisfiesWantedFields = (candidate: MetadataLookupCandidate) => {
        const fields = candidateToFields(candidate)
        return wantedFields.every((field) =>
            field === "artwork"
                ? hasCover(candidate)
                : !isFieldEmptyInCandidate(fields, field)
        )
    }

    const items: MetadataEditorItem[] = []
    for (const itemId of input.itemIds ?? []) {
        const item = getEditorItem(fastify, itemId)
        if (item) {
            items.push(item)
        }
    }

    cancelSelectionRequested = false
    currentSelectionJob = {
        ...idleSelectionJob(),
        jobId: randomUUID(),
        status: "queued",
        operation,
        totalItems: items.length,
        overwriteExisting,
        minConfidence,
        startedAt: new Date().toISOString(),
        results: [],
    }

    void (async () => {
        currentSelectionJob = { ...currentSelectionJob, status: "running" }
        const results: MetadataSelectionResult[] = []

        const publish = () => {
            currentSelectionJob = {
                ...currentSelectionJob,
                processedItems: results.length,
                ...summarizeSelection(results),
                results,
            }
        }

        const push = (entry: MetadataSelectionResult) => {
            results.push(entry)
            publish()
        }

        try {
            for (let index = 0; index < items.length; index += 1) {
                if (cancelSelectionRequested) {
                    currentSelectionJob = {
                        ...currentSelectionJob,
                        status: "cancelled",
                        finishedAt: new Date().toISOString(),
                        currentItem: null,
                        processedItems: results.length,
                        ...summarizeSelection(results),
                        results,
                    }
                    return
                }

                const item = items[index]
                currentSelectionJob = {
                    ...currentSelectionJob,
                    currentItem: item.filename,
                    processedItems: results.length,
                }

                const existingCode = item.code?.trim() ? normalizeCode(item.code) : null
                const base: MetadataSelectionResult = {
                    itemId: item.id,
                    filename: item.filename,
                    relativePath: item.relativePath,
                    status: "skipped",
                    code: existingCode,
                    appliedFields: [],
                    artworkPath: null,
                    detail: "",
                }

                if (item.isExcluded) {
                    push({
                        ...base,
                        status: "skipped",
                        detail: "Marked as not a JAV video.",
                    })
                    continue
                }

                if (operation === "artwork" && item.thumbnailPath && !overwriteExisting) {
                    push({
                        ...base,
                        status: "already-has",
                        detail: "Already has artwork. Turn on overwrite to replace it.",
                    })
                    continue
                }

                // Nothing to do for a file that already has every field we would
                // write, so skip it without asking the sites about it. This uses
                // the same emptiness test the apply step uses, so the two agree.
                if (operation === "metadata" && !overwriteExisting) {
                    const nothingMissing = wantedFields.every(
                        (field) => !FIELD_IS_EMPTY[field](item)
                    )

                    if (nothingMissing) {
                        push({
                            ...base,
                            status: "already-has",
                            detail: "Nothing on this file is missing.",
                        })
                        continue
                    }
                }

                const inferred = item.inferredCodes.filter(
                    (candidate) => candidate.confidence >= minConfidence
                )
                const chosenCode = existingCode ?? inferred[0]?.code ?? null

                if (!chosenCode) {
                    push({
                        ...base,
                        status: "no-code",
                        detail:
                            "No code on this file, and none could be read from its name or title.",
                    })
                    continue
                }

                const chosen = { ...base, code: chosenCode }

                try {
                    // Batch runs stop at the first source that has what we need
                    // instead of asking every configured site for every file.
                    const outcome = await lookupWithCache(fastify, chosenCode, {
                        stopWhen:
                            operation === "artwork"
                                ? (entry) => hasCover(entry)
                                : satisfiesWantedFields,
                        preferredOrder:
                            operation === "artwork"
                                ? ARTWORK_PROVIDER_PREFERENCE
                                : undefined,
                    })

                    if (operation === "artwork") {
                        const preferred = preferredCandidateFor(
                            "thumbnail",
                            outcome.candidates
                        )
                        const source = preferred
                            ? pickArtworkCandidate(preferred, outcome.candidates)
                            : null

                        if (!source?.coverUrl?.trim()) {
                            push({
                                ...chosen,
                                status: "not-found",
                                detail: outcome.candidates.length
                                    ? "No source returned a cover image for this code."
                                    : "No provider answered for this code.",
                            })
                        } else {
                            const artwork = await downloadArtworkForItem(
                                fastify,
                                item,
                                source.coverUrl,
                                { overwrite: overwriteExisting }
                            )

                            if (artwork.saved) {
                                push({
                                    ...chosen,
                                    status: "saved",
                                    artworkPath: artwork.path,
                                    detail: `Cover saved from ${source.providerLabel}.`,
                                })
                            } else {
                                push({
                                    ...chosen,
                                    status: "skipped",
                                    detail:
                                        artwork.skippedReason ??
                                        "The artwork was not saved.",
                                })
                            }
                        }
                        continue
                    }

                    const candidate = bestCandidateForFields(
                        wantedFields,
                        outcome.candidates
                    )

                    if (!candidate) {
                        push({
                            ...chosen,
                            status: "not-found",
                            detail: outcome.errors.length
                                ? outcome.errors
                                      .map(
                                          (entry) =>
                                              `${entry.providerLabel}: ${entry.message}`
                                      )
                                      .join(" | ")
                                : "No provider returned metadata for this code.",
                        })
                        continue
                    }

                    const filtered = filterFieldsForItem(
                        candidateToFields(candidate),
                        item,
                        { overwriteExisting, requestedFields: wantedFields }
                    )
                    const wantsArtwork =
                        wantedFields.includes("artwork") &&
                        (overwriteExisting || !item.thumbnailPath)
                    const artworkSource = wantsArtwork
                        ? pickArtworkCandidate(candidate, outcome.candidates)
                        : null
                    const artwork = wantsArtwork
                        ? await downloadArtworkForItem(
                              fastify,
                              item,
                              artworkSource?.coverUrl ?? "",
                              { overwrite: overwriteExisting }
                          )
                        : null

                    if (!filtered.appliedFields.length && !artwork?.saved) {
                        push({
                            ...chosen,
                            status: "skipped",
                            detail:
                                artwork?.skippedReason ??
                                "Everything the provider returned is already present.",
                        })
                    } else {
                        if (filtered.appliedFields.length) {
                            updateItemMetadata(
                                fastify,
                                item.id,
                                filtered.applied,
                                { source: candidate.provider, action: "fetch" }
                            )
                        }

                        const parts: string[] = []
                        if (filtered.appliedFields.length) {
                            parts.push(`filled ${filtered.appliedFields.join(", ")}`)
                        }
                        if (artwork?.saved) {
                            parts.push("saved artwork")
                        }

                        push({
                            ...chosen,
                            status: "saved",
                            appliedFields: filtered.appliedFields,
                            artworkPath: artwork?.saved ? artwork.path : null,
                            detail: `${parts.join(" and ")} from ${candidate.providerLabel}.`,
                        })
                    }
                } catch (error) {
                    push({
                        ...chosen,
                        status: "failed",
                        detail:
                            error instanceof Error ? error.message : "The fetch failed.",
                    })
                }
            }

            currentSelectionJob = {
                ...currentSelectionJob,
                status: "completed",
                finishedAt: new Date().toISOString(),
                currentItem: null,
                processedItems: results.length,
                ...summarizeSelection(results),
                results,
            }
        } catch (error) {
            currentSelectionJob = {
                ...currentSelectionJob,
                status: "failed",
                finishedAt: new Date().toISOString(),
                currentItem: null,
                error: error instanceof Error ? error.message : "The job failed.",
                ...summarizeSelection(results),
                results,
            }
        } finally {
            if (results.some((entry) => entry.status === "saved")) {
                invalidateCodeKnowledge()
                invalidateDuplicateCache()
            }
        }
    })()

    return currentSelectionJob
}
