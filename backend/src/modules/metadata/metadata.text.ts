/**
 * Text helpers for scraping.
 *
 * Every function here takes `unknown` and returns `string | null` instead of
 * assuming a string. Remote responses are not type-safe: a field that is a
 * string on one movie can be a number, an array, or an object on the next, and a
 * single unexpected type must not take down a lookup for the whole library.
 */

const NAMED_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ldquo: "\u201c",
    rdquo: "\u201d",
    hellip: "\u2026",
}

/** Turns anything into a trimmed string, or null when there is nothing useful. */
export const asText = (value: unknown): string | null => {
    if (typeof value === "string") {
        return value
    }

    if (typeof value === "number" || typeof value === "boolean") {
        return String(value)
    }

    return null
}

export const decodeEntities = (value: string) =>
    value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
        if (/^#x/i.test(entity)) {
            const parsed = Number.parseInt(entity.slice(2), 16)
            return Number.isFinite(parsed) ? String.fromCodePoint(parsed) : match
        }

        if (entity.startsWith("#")) {
            const parsed = Number.parseInt(entity.slice(1), 10)
            return Number.isFinite(parsed) ? String.fromCodePoint(parsed) : match
        }

        return NAMED_ENTITIES[entity.toLowerCase()] ?? match
    })

export const normalizeWhitespace = (value: unknown): string | null => {
    const text = asText(value)
    if (text === null) {
        return null
    }

    const normalized = decodeEntities(text).replace(/\s+/g, " ").trim()
    return normalized ? normalized : null
}

/** Strips tags, decodes entities, and collapses whitespace. Never throws. */
export const stripHtml = (value: unknown): string | null => {
    const text = asText(value)
    if (text === null) {
        return null
    }

    return normalizeWhitespace(text.replace(/<[^>]*>/g, " "))
}
