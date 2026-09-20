import { FastifyInstance } from "fastify"
import { randomUUID } from "crypto"
import { downloadArtworkForItem } from "./metadata.artwork"
import { normalizeCode } from "./metadata.codes"
import {
    getProviderStatuses,
    lookupMetadataByCode,
    ProviderLookupOutcome,
} from "./metadata.providers"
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
    MetadataUpdateInput,
    MetadataValueListResult,
} from "./metadata.types"

const CACHE_MAX_AGE_DAYS = 30
const FETCH_RATE_LIMIT_MS = 250
const DEFAULT_MIN_CONFIDENCE = 0.35

const delay = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
    })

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
    options?: { providers?: string[]; refresh?: boolean }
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

    const fetched = providersNeedingNetwork.length
        ? await lookupMetadataByCode(normalized, {
              providers: providersNeedingNetwork,
              onCandidate: (candidate) => writeCachedCandidate(fastify, candidate),
          })
        : { candidates: [], errors: [] }

    const order = new Map(statuses.map((status, index) => [status.id, index]))
    const candidates = [...cached, ...fetched.candidates].sort(
        (left, right) =>
            (order.get(left.provider) ?? 99) - (order.get(right.provider) ?? 99)
    )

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
const preferredCandidateFor = (
    missingField: MetadataMissingField,
    candidates: MetadataLookupCandidate[]
): MetadataLookupCandidate | null => {
    if (!candidates.length) {
        return null
    }

    const has = (candidate: MetadataLookupCandidate) => {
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

    return candidates.find(has) ?? candidates[0]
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
    }
) => {
    const item = getEditorItem(fastify, input.itemId)
    if (!item) {
        return null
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
                    const outcome = await lookupWithCache(fastify, chosenCode)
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

                if (index < items.length) {
                    await delay(FETCH_RATE_LIMIT_MS)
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
