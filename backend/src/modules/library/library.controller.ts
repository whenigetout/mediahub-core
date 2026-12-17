import { FastifyInstance } from "fastify"
import { createReadStream, promises as fs } from "fs"
import path from "path"
import {
    createSearchPreset,
    executeNaturalLanguageSearch,
    fetchAiSearchStatus,
    fetchCurrentScanJob,
    fetchConfiguredRoots,
    fetchLibraryItem,
    fetchSearchPresets,
    fetchLibrarySearchResults,
    fetchLibrarySuggestions,
    fetchLibraryStats,
    removeConfiguredRoot,
    removeSearchPreset,
    startLibraryScan,
} from "./library.service"
import {
    CreateSearchPresetInput,
    LibrarySearchParams,
    ScanRequest,
} from "./library.types"

const getContentType = (filePath: string) => {
    switch (path.extname(filePath).toLowerCase()) {
        case ".jpg":
        case ".jpeg":
            return "image/jpeg"
        case ".png":
            return "image/png"
        case ".webp":
            return "image/webp"
        case ".mp4":
            return "video/mp4"
        case ".mkv":
            return "video/x-matroska"
        case ".webm":
            return "video/webm"
        case ".m4v":
            return "video/x-m4v"
        case ".mov":
            return "video/quicktime"
        default:
            return "application/octet-stream"
    }
}

export async function libraryRoutes(fastify: FastifyInstance) {
    fastify.get<{ Params: { id: string } }>("/library/items/:id/watch", async request =>
        fastify.db.prepare("SELECT * FROM watch_stats WHERE item_id = ?").get(request.params.id) ?? null
    )

    fastify.post<{
        Params: { id: string }
        Body: { position: number; seconds: number; completed: boolean }
    }>("/library/items/:id/watch", {
        schema: {
            body: {
                type: "object",
                required: ["position", "seconds", "completed"],
                properties: {
                    position: { type: "number", minimum: 0 },
                    seconds: { type: "number", minimum: 0, maximum: 60 },
                    completed: { type: "boolean" },
                },
            },
        },
    }, async (request, reply) => {
        const { id } = request.params
        if (!fetchLibraryItem(fastify, id)) return reply.code(404).send({ message: "Item not found." })
        const { position, seconds, completed } = request.body
        fastify.db.prepare(`
            INSERT INTO watch_stats VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(item_id) DO UPDATE SET
                position_seconds = excluded.position_seconds,
                watched_seconds = watched_seconds + excluded.watched_seconds,
                completions = completions + excluded.completions,
                last_watched_at = excluded.last_watched_at
        `).run(id, position, seconds, Number(completed))
        return { saved: true }
    })

    fastify.get("/library/roots", async () => {
        return {
            roots: fetchConfiguredRoots(fastify),
        }
    })

    fastify.delete("/library/roots/:id", async (request, reply) => {
        const { id } = request.params as { id: string }
        removeConfiguredRoot(fastify, id)
        return reply.code(204).send()
    })

    fastify.get("/library/stats", async () => {
        return fetchLibraryStats(fastify)
    })

    fastify.get("/library/status", async () => {
        return {
            backend: {
                available: true,
                message: "Backend is connected.",
            },
            ai: await fetchAiSearchStatus(),
        }
    })

    fastify.get("/library/presets", async () => {
        return {
            presets: fetchSearchPresets(fastify),
        }
    })

    fastify.post("/library/presets", async (request, reply) => {
        const body = (request.body ?? {}) as CreateSearchPresetInput
        if (!body.name?.trim()) {
            return reply.code(400).send({ message: "Preset name is required." })
        }

        return reply.code(201).send(
            createSearchPreset(fastify, {
                name: body.name.trim(),
                params: body.params ?? {},
            })
        )
    })

    fastify.delete("/library/presets/:id", async (request, reply) => {
        const { id } = request.params as { id: string }
        removeSearchPreset(fastify, id)
        return reply.code(204).send()
    })

    fastify.get("/library/scan/current", async () => {
        return fetchCurrentScanJob()
    })

    fastify.get("/library/search", async (request) => {
        const query = request.query as Record<string, string | undefined>

        const params: LibrarySearchParams = {
            q: query.q,
            alternatives: typeof query.alternatives === "string"
                ? query.alternatives.slice(0, 500).split(",").slice(0, 5) : undefined,
            actress: query.actress,
            tag: query.tag,
            includeTags: query.includeTags
                ? query.includeTags.split(",").map((tag) => tag.trim()).filter(Boolean)
                : undefined,
            excludeTags: query.excludeTags
                ? query.excludeTags.split(",").map((tag) => tag.trim()).filter(Boolean)
                : undefined,
            studio: query.studio,
            code: query.code,
            metadataStatus: query.metadataStatus,
            yearFrom: query.yearFrom ? Number.parseInt(query.yearFrom, 10) : undefined,
            yearTo: query.yearTo ? Number.parseInt(query.yearTo, 10) : undefined,
            sort: (query.sort as LibrarySearchParams["sort"]) ?? undefined,
            limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
            offset: query.offset ? Number.parseInt(query.offset, 10) : undefined,
            all: query.all === "1",
            includeExcluded: query.includeExcluded === "1",
        }

        return fetchLibrarySearchResults(fastify, params)
    })

    fastify.get("/library/suggestions", async (request) => {
        const { q } = request.query as { q?: string }
        return {
            suggestions: fetchLibrarySuggestions(fastify, q ?? ""),
        }
    })

    fastify.post("/library/natural-search", async (request, reply) => {
        const { input } = (request.body ?? {}) as { input?: string }
        if (!input?.trim()) {
            return reply
                .code(400)
                .send({ message: "Natural-language input is required." })
        }

        return executeNaturalLanguageSearch(fastify, input.trim())
    })

    fastify.post("/library/scan", async (request, reply) => {
        const body = (request.body ?? {}) as ScanRequest
        const scanJob = startLibraryScan(fastify, body.roots)
        return reply.code(202).send(scanJob)
    })

    fastify.get("/library/items/:id", async (request, reply) => {
        const { id } = request.params as { id: string }
        const item = fetchLibraryItem(fastify, id)

        if (!item) {
            return reply.code(404).send({ message: "Library item not found." })
        }

        return item
    })

    fastify.get("/library/items/:id/thumbnail", async (request, reply) => {
        const { id } = request.params as { id: string }
        const item = fetchLibraryItem(fastify, id)

        if (!item?.thumbnailPath) {
            return reply.code(404).send({ message: "Thumbnail not found." })
        }

        try {
            const buffer = await fs.readFile(item.thumbnailPath)
            reply.header("Content-Type", getContentType(item.thumbnailPath))
            reply.header("Cache-Control", "no-store")
            return reply.send(buffer)
        } catch {
            return reply.code(404).send({ message: "Thumbnail not found." })
        }
    })

    fastify.get("/library/items/:id/stream", async (request, reply) => {
        const { id } = request.params as { id: string }
        const item = fetchLibraryItem(fastify, id)

        if (!item?.isAvailable) {
            return reply.code(404).send({ message: "Video file not available." })
        }

        try {
            const stat = await fs.stat(item.videoPath)
            const rangeHeader = request.headers.range
            const contentType = getContentType(item.videoPath)

            if (!rangeHeader) {
                reply.header("Content-Type", contentType)
                reply.header("Content-Length", stat.size.toString())
                reply.header("Accept-Ranges", "bytes")
                return reply.send(createReadStream(item.videoPath))
            }

            const rangeMatch = rangeHeader.match(/bytes=(\d*)-(\d*)/)
            if (!rangeMatch) {
                return reply.code(416).send({ message: "Invalid range header." })
            }

            const start = rangeMatch[1] ? Number.parseInt(rangeMatch[1], 10) : 0
            const end = rangeMatch[2]
                ? Number.parseInt(rangeMatch[2], 10)
                : stat.size - 1

            if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= stat.size) {
                return reply.code(416).send({ message: "Requested range not satisfiable." })
            }

            reply.code(206)
            reply.header("Content-Type", contentType)
            reply.header("Accept-Ranges", "bytes")
            reply.header("Content-Length", (end - start + 1).toString())
            reply.header("Content-Range", `bytes ${start}-${end}/${stat.size}`)

            return reply.send(createReadStream(item.videoPath, { start, end }))
        } catch {
            return reply.code(404).send({ message: "Video file not found." })
        }
    })
}
