import { FastifyInstance } from "fastify"
import {
    applySuggestedCodes,
    applyFetchResults,
    applyLookupCandidate,
    cancelFetchJob,
    cancelSelectionJob,
    disableFastMode,
    enableFastMode,
    fetchCurrentFetchJob,
    fetchCurrentSelectionJob,
    fetchEditorItem,
    fetchEditorItems,
    fetchEditorSummary,
    fetchMergeableValues,
    fetchRateLimitOverview,
    findDuplicateValues,
    lookupMetadata,
    runMerge,
    saveEditorItem,
    setExcludedItems,
    startFetchJob,
    startSelectionJob,
} from "./metadata.service"
import {
    EditableMetadataField,
    MergeableMetadataField,
    MetadataFetchApplyInput,
    MetadataFetchStartInput,
    MetadataItemQuery,
    MetadataLookupCandidate,
    MetadataMissingField,
    MetadataSelectionOperation,
    MetadataUpdateInput,
} from "./metadata.types"

const MERGEABLE_FIELDS: MergeableMetadataField[] = ["actress", "tag", "studio"]
const MISSING_FIELDS: MetadataMissingField[] = [
    "code",
    "title",
    "actress",
    "studio",
    "year",
    "runtime",
    "plot",
    "thumbnail",
]
const EDITABLE_FIELDS: EditableMetadataField[] = [
    "title",
    "code",
    "studio",
    "actresses",
    "tags",
    "plot",
    "year",
    "runtimeMinutes",
    "artwork",
]
const SORT_OPTIONS = ["recent", "title", "year", "code", "incomplete", "edited"]

const parseMergeableField = (value: unknown): MergeableMetadataField | null =>
    typeof value === "string" &&
    MERGEABLE_FIELDS.includes(value.trim().toLowerCase() as MergeableMetadataField)
        ? (value.trim().toLowerCase() as MergeableMetadataField)
        : null

const parseMissingFields = (value: string | undefined) =>
    value
        ? value
              .split(",")
              .map((entry) => entry.trim().toLowerCase())
              .filter((entry): entry is MetadataMissingField =>
                  MISSING_FIELDS.includes(entry as MetadataMissingField)
              )
        : []

const parseEditableFields = (value: unknown): EditableMetadataField[] | undefined => {
    if (!Array.isArray(value)) {
        return undefined
    }

    const fields = value
        .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
        .filter((entry): entry is EditableMetadataField =>
            EDITABLE_FIELDS.includes(entry as EditableMetadataField)
        )

    return fields.length ? fields : undefined
}

const asStringArray = (value: unknown, field: string) => {
    if (value === undefined) {
        return undefined
    }

    if (!Array.isArray(value)) {
        throw new Error(`${field} must be an array of strings.`)
    }

    return value
        .map((entry) => (typeof entry === "string" ? entry : String(entry ?? "")))
        .map((entry) => entry.trim())
        .filter(Boolean)
}

const asNullableString = (value: unknown, field: string) => {
    if (value === undefined) {
        return undefined
    }

    if (value === null) {
        return null
    }

    if (typeof value === "string") {
        return value
    }

    if (typeof value === "number") {
        return String(value)
    }

    throw new Error(`${field} must be a string or null.`)
}

const asNullableNumber = (value: unknown, field: string) => {
    if (value === undefined) {
        return undefined
    }

    if (value === null || value === "") {
        return null
    }

    const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10)
    if (!Number.isFinite(parsed)) {
        throw new Error(`${field} must be a number or null.`)
    }

    return parsed
}

/** Converts a request body into a partial update, rejecting wrong shapes. */
const parseUpdateInput = (body: Record<string, unknown>): MetadataUpdateInput => ({
    title: asNullableString(body.title, "title"),
    code: asNullableString(body.code, "code"),
    studio: asNullableString(body.studio, "studio"),
    plot: asNullableString(body.plot, "plot"),
    year: asNullableNumber(body.year, "year"),
    runtimeMinutes: asNullableNumber(body.runtimeMinutes, "runtimeMinutes"),
    actresses: asStringArray(body.actresses, "actresses"),
    tags: asStringArray(body.tags, "tags"),
})

export async function metadataRoutes(fastify: FastifyInstance) {
    fastify.get("/metadata/summary", async () => fetchEditorSummary(fastify))

    fastify.get("/metadata/ratelimit", async () => fetchRateLimitOverview())

    fastify.post("/metadata/ratelimit/boost", async (request) => {
        const body = (request.body ?? {}) as Record<string, unknown>

        // Off unless asked for: the safe pace is the default.
        if (body.enabled === false) {
            return disableFastMode()
        }

        return enableFastMode({
            minutes:
                typeof body.minutes === "number" && Number.isFinite(body.minutes)
                    ? body.minutes
                    : undefined,
            factor:
                typeof body.factor === "number" && Number.isFinite(body.factor)
                    ? body.factor
                    : undefined,
        })
    })

    fastify.get("/metadata/items", async (request) => {
        const query = request.query as Record<string, string | undefined>

        const params: MetadataItemQuery = {
            q: query.q,
            missing: parseMissingFields(query.missing),
            missingMode: query.missingMode === "all" ? "all" : "any",
            status:
                query.status === "missing" || query.status === "partial"
                    ? query.status
                    : "all",
            sort: SORT_OPTIONS.includes(query.sort ?? "")
                ? (query.sort as MetadataItemQuery["sort"])
                : "recent",
            limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
            offset: query.offset ? Number.parseInt(query.offset, 10) : undefined,
            includeUnavailable: query.includeUnavailable === "1",
            excluded:
                query.excluded === "only" || query.excluded === "include"
                    ? query.excluded
                    : "hide",
            possibleNonJav: query.possibleNonJav === "1",
        }

        return fetchEditorItems(fastify, params)
    })

    fastify.get("/metadata/items/:id", async (request, reply) => {
        const { id } = request.params as { id: string }
        const item = fetchEditorItem(fastify, id)

        if (!item) {
            return reply.code(404).send({ message: "Library item not found." })
        }

        return item
    })

    fastify.patch("/metadata/items/:id", async (request, reply) => {
        const { id } = request.params as { id: string }
        const body = (request.body ?? {}) as Record<string, unknown>

        try {
            const item = saveEditorItem(fastify, id, parseUpdateInput(body))
            if (!item) {
                return reply.code(404).send({ message: "Library item not found." })
            }

            return item
        } catch (error) {
            return reply
                .code(400)
                .send({ message: error instanceof Error ? error.message : "Invalid body." })
        }
    })

    fastify.get("/metadata/values", async (request, reply) => {
        const query = request.query as Record<string, string | undefined>
        const field = parseMergeableField(query.field)

        if (!field) {
            return reply
                .code(400)
                .send({ message: "field must be one of actress, tag, studio." })
        }

        return fetchMergeableValues(fastify, field, {
            q: query.q,
            limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
        })
    })

    fastify.get("/metadata/duplicates", async (request, reply) => {
        const query = request.query as Record<string, string | undefined>
        const field = parseMergeableField(query.field)

        if (!field) {
            return reply
                .code(400)
                .send({ message: "field must be one of actress, tag, studio." })
        }

        return findDuplicateValues(fastify, field, {
            threshold: query.threshold
                ? Number.parseFloat(query.threshold)
                : undefined,
            limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
        })
    })

    fastify.post("/metadata/merge", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const field = parseMergeableField(body.field)
        const target = typeof body.target === "string" ? body.target.trim() : ""
        const sources = Array.isArray(body.sources)
            ? body.sources
                  .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
                  .filter(Boolean)
            : []

        if (!field) {
            return reply
                .code(400)
                .send({ message: "field must be one of actress, tag, studio." })
        }

        if (!target) {
            return reply.code(400).send({ message: "A target value is required." })
        }

        if (!sources.length) {
            return reply
                .code(400)
                .send({ message: "At least one source value is required." })
        }

        return runMerge(fastify, {
            field,
            sources,
            target,
            includeLegacy: body.includeLegacy !== false,
        })
    })

    fastify.post("/metadata/lookup", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const itemId = typeof body.itemId === "string" ? body.itemId : undefined
        const code = typeof body.code === "string" ? body.code : undefined
        const providers = asStringArray(body.providers, "providers")

        if (!itemId && !code?.trim()) {
            return reply
                .code(400)
                .send({ message: "Provide an itemId or a code to look up." })
        }

        if (itemId && !fetchEditorItem(fastify, itemId)) {
            return reply.code(404).send({ message: "Library item not found." })
        }

        return lookupMetadata(fastify, {
            itemId,
            code,
            providers,
            refresh: body.refresh === true,
        })
    })

    fastify.post("/metadata/apply", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const itemId = typeof body.itemId === "string" ? body.itemId : ""
        const candidate = body.candidate as MetadataLookupCandidate | undefined

        if (!itemId || !candidate?.provider) {
            return reply
                .code(400)
                .send({ message: "itemId and a candidate are required." })
        }

        const expectedCode = typeof body.expectedCode === "string" ? body.expectedCode : undefined
        const result = await applyLookupCandidate(fastify, {
            itemId,
            candidate,
            expectedCode,
            alternativeCandidates: Array.isArray(body.alternativeCandidates)
                ? (body.alternativeCandidates as MetadataLookupCandidate[])
                : undefined,
            overwriteExisting: body.overwriteExisting === true,
            applyFields: parseEditableFields(body.applyFields),
        })

        if (!result) {
            return expectedCode
                ? reply.code(409).send({ message: "The item or matching code changed. Refresh and retry." })
                : reply.code(404).send({ message: "Library item not found." })
        }

        return result
    })

    fastify.post("/metadata/fetch", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const missingField =
            typeof body.missingField === "string" &&
            MISSING_FIELDS.includes(body.missingField as MetadataMissingField)
                ? (body.missingField as MetadataMissingField)
                : "code"

        const input: MetadataFetchStartInput = {
            missingField,
            all: body.all === true,
            limit:
                typeof body.limit === "number"
                    ? body.limit
                    : body.limit
                      ? Number.parseInt(String(body.limit), 10)
                      : undefined,
            minConfidence:
                typeof body.minConfidence === "number"
                    ? body.minConfidence
                    : body.minConfidence
                      ? Number.parseFloat(String(body.minConfidence))
                      : undefined,
            includeUnavailable: body.includeUnavailable === true,
            includeExcluded: body.includeExcluded === true,
        }

        return reply.code(202).send(startFetchJob(fastify, input))
    })

    fastify.post("/metadata/exclude", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const itemIds = asStringArray(body.itemIds, "itemIds") ?? []

        if (!itemIds.length) {
            return reply
                .code(400)
                .send({ message: "At least one itemId is required." })
        }

        return setExcludedItems(fastify, {
            itemIds,
            excluded: body.excluded !== false,
            reason:
                typeof body.reason === "string" && body.reason.trim()
                    ? body.reason.trim()
                    : "not-jav",
        })
    })

    fastify.post("/metadata/apply-codes", async (request) => {
        const body = (request.body ?? {}) as Record<string, unknown>

        return applySuggestedCodes(fastify, {
            itemIds: asStringArray(body.itemIds, "itemIds"),
            all: body.all === true,
            minConfidence:
                typeof body.minConfidence === "number"
                    ? body.minConfidence
                    : body.minConfidence
                      ? Number.parseFloat(String(body.minConfidence))
                      : undefined,
            overwriteExisting: body.overwriteExisting === true,
        })
    })

    fastify.get("/metadata/fetch/current", async () => fetchCurrentFetchJob())

    fastify.post("/metadata/bulk", async (request, reply) => {
        const body = (request.body ?? {}) as Record<string, unknown>
        const itemIds = asStringArray(body.itemIds, "itemIds") ?? []

        if (!itemIds.length) {
            return reply
                .code(400)
                .send({ message: "At least one itemId is required." })
        }

        const operation: MetadataSelectionOperation =
            body.operation === "metadata" ? "metadata" : "artwork"

        return reply.code(202).send(
            startSelectionJob(fastify, {
                itemIds,
                operation,
                overwriteExisting: body.overwriteExisting === true,
                minConfidence:
                    typeof body.minConfidence === "number"
                        ? body.minConfidence
                        : body.minConfidence
                          ? Number.parseFloat(String(body.minConfidence))
                          : undefined,
                applyFields: parseEditableFields(body.applyFields),
            })
        )
    })

    fastify.get("/metadata/bulk/current", async () => fetchCurrentSelectionJob())

    fastify.post("/metadata/bulk/cancel", async () => cancelSelectionJob())

    fastify.post("/metadata/fetch/apply", async (request) => {
        const body = (request.body ?? {}) as MetadataFetchApplyInput

        return applyFetchResults(fastify, {
            itemIds: Array.isArray(body.itemIds) ? body.itemIds : undefined,
            items: Array.isArray(body.items)
                ? body.items.map((entry) => ({
                      itemId: String(entry?.itemId ?? ""),
                      candidate: entry?.candidate,
                      alternativeCandidates: Array.isArray(entry?.alternativeCandidates)
                          ? entry.alternativeCandidates
                          : undefined,
                      fields: entry?.fields,
                      applyFields: parseEditableFields(entry?.applyFields),
                  }))
                : undefined,
            alternativeCandidates: Array.isArray(body.alternativeCandidates)
                ? body.alternativeCandidates
                : undefined,
            overwriteExisting: body.overwriteExisting === true,
            applyFields: parseEditableFields(body.applyFields),
        })
    })

    fastify.post("/metadata/fetch/cancel", async () => cancelFetchJob())
}
