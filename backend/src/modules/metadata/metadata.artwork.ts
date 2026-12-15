/**
 * Artwork fetching.
 *
 * The sites hand out a cover URL; the library wants an image file. So a fetched
 * cover is downloaded and written next to the video using the same
 * `<video name>.jpg` convention the scanner already looks for. That makes the
 * artwork durable: the next scan rediscovers it from the filesystem rather than
 * relying on the database row.
 *
 * Two things are deliberately careful here. The download is capped and must
 * really be an image, because a throttled site answers with an HTML error page;
 * and an existing artwork file is never replaced unless the caller says so.
 */

import { FastifyInstance } from "fastify"
import { promises as fs } from "fs"
import path from "path"
import { noteResponse, withRateLimit } from "./metadata.ratelimit"
import { setItemThumbnailPath } from "./metadata.repository"
import { MetadataArtworkResult, MetadataEditorItem } from "./metadata.types"

const IMAGE_EXTENSIONS: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/pjpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

const MAX_ARTWORK_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 20_000

const skipped = (reason: string): MetadataArtworkResult => ({
    saved: false,
    path: null,
    bytes: null,
    contentType: null,
    overwritten: false,
    skippedReason: reason,
})

const getTimeoutMs = () => {
    const configured = Number.parseInt(process.env.METADATA_TIMEOUT_MS ?? "", 10)
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS
}

const getUserAgent = () =>
    process.env.METADATA_USER_AGENT?.trim() ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

/** Streams the body with a hard cap so a huge file cannot fill the disk. */
const readBodyWithLimit = async (response: Response, limit: number) => {
    const reader = response.body?.getReader()
    if (!reader) {
        throw new Error("The image response had no body.")
    }

    const chunks: Buffer[] = []
    let total = 0

    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }

        if (!value) {
            continue
        }

        total += value.byteLength
        if (total > limit) {
            await reader.cancel()
            throw new Error(
                `The image is larger than the ${Math.round(limit / 1024 / 1024)} MB limit.`
            )
        }

        chunks.push(Buffer.from(value))
    }

    return Buffer.concat(chunks)
}

const deriveExtension = (contentType: string, url: string) => {
    const normalizedType = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
    const fromType = IMAGE_EXTENSIONS[normalizedType]
    if (fromType) {
        return { extension: fromType, contentType: normalizedType, isImage: true }
    }

    // Some hosts serve images as octet-stream; trust the file extension then.
    const fromUrl = path.extname(new URL(url).pathname).toLowerCase()
    if ([".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(fromUrl)) {
        return {
            extension: fromUrl === ".jpeg" ? ".jpg" : fromUrl,
            contentType: normalizedType || "image/unknown",
            isImage: true,
        }
    }

    return { extension: "", contentType: normalizedType, isImage: false }
}

/**
 * Downloads `coverUrl` and stores it beside the video.
 *
 * Returns a result instead of throwing so one bad image cannot fail a batch run.
 */
export const downloadArtworkForItem = async (
    fastify: FastifyInstance,
    item: MetadataEditorItem,
    coverUrl: string,
    options?: { overwrite?: boolean }
): Promise<MetadataArtworkResult> => {
    const trimmedUrl = coverUrl.trim()
    if (!trimmedUrl) {
        return skipped("The provider did not return a cover image.")
    }

    let parsedUrl: URL
    try {
        parsedUrl = new URL(trimmedUrl)
    } catch {
        return skipped("The cover URL was not a valid URL.")
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return skipped("Only http and https cover URLs are downloaded.")
    }

    const existingPath = item.thumbnailPath?.trim() || null
    if (existingPath && !options?.overwrite) {
        return skipped("This file already has artwork. Enable overwrite to replace it.")
    }

    const folderPath = path.dirname(item.videoPath)
    const videoBaseName = path.basename(
        item.videoPath,
        path.extname(item.videoPath)
    )

    type DownloadOutcome =
        | { ok: true; buffer: Buffer; contentType: string; extension: string }
        | { ok: false; reason: string }

    // Cover images come from the same sites that ban for hammering, so the
    // download is paced per host. The timeout only starts once our turn comes
    // round, otherwise a queued download would time out before it was sent.
    const imageKey = `image:${parsedUrl.hostname}`
    let outcome: DownloadOutcome

    try {
        outcome = await withRateLimit<DownloadOutcome>(
            imageKey,
            parsedUrl.hostname,
            async () => {
                const controller = new AbortController()
                const timer = setTimeout(() => controller.abort(), getTimeoutMs())

                try {
                    const response = await fetch(parsedUrl.toString(), {
                        redirect: "follow",
                        signal: controller.signal,
                        headers: {
                            "User-Agent": getUserAgent(),
                            Accept: "image/avif,image/webp,image/jpeg,image/png,image/*;q=0.8",
                        },
                    })

                    noteResponse(imageKey, parsedUrl.hostname, {
                        status: response.status,
                        retryAfter: response.headers.get("retry-after"),
                    })

                    if (!response.ok) {
                        return {
                            ok: false,
                            reason: `The cover download returned HTTP ${response.status}.`,
                        }
                    }

                    const derived = deriveExtension(
                        response.headers.get("content-type") ?? "",
                        response.url || parsedUrl.toString()
                    )

                    if (!derived.isImage) {
                        return {
                            ok: false,
                            reason: `The cover URL returned ${
                                derived.contentType || "an unknown type"
                            } instead of an image.`,
                        }
                    }

                    return {
                        ok: true,
                        buffer: await readBodyWithLimit(response, MAX_ARTWORK_BYTES),
                        contentType: derived.contentType,
                        extension: derived.extension,
                    }
                } finally {
                    clearTimeout(timer)
                }
            }
        )
    } catch (error) {
        const message =
            error instanceof Error
                ? error.name === "AbortError"
                    ? `The cover download timed out after ${getTimeoutMs()} ms.`
                    : error.message
                : "The cover download failed."
        return skipped(message)
    }

    if (!outcome.ok) {
        return skipped(outcome.reason)
    }

    const buffer = outcome.buffer
    const contentType = outcome.contentType
    const extension = outcome.extension

    if (!buffer.length) {
        return skipped("The cover download returned an empty file.")
    }

    // Replacing existing artwork keeps its current file name so other tools and
    // the thumbnail endpoint keep working; new artwork follows the scanner's
    // "<video name>.jpg" convention so a rescan finds it.
    const targetPath = existingPath ?? path.join(folderPath, `${videoBaseName}${extension}`)

    if (path.dirname(path.resolve(targetPath)) !== path.resolve(folderPath)) {
        return skipped("The artwork target is outside the video's folder.")
    }

    const temporaryPath = `${targetPath}.download`

    try {
        await fs.writeFile(temporaryPath, buffer)
        await fs.rename(temporaryPath, targetPath)
    } catch (error) {
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
        return skipped(
            error instanceof Error
                ? `Could not write the artwork file: ${error.message}`
                : "Could not write the artwork file."
        )
    }

    setItemThumbnailPath(fastify, item.id, targetPath)

    return {
        saved: true,
        path: targetPath,
        bytes: buffer.length,
        contentType,
        overwritten: Boolean(existingPath),
        skippedReason: null,
    }
}
