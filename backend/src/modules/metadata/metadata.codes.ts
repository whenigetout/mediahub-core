/**
 * Product-code helpers shared by the scanner and the metadata editor.
 *
 * The scanner only ever needs one guess: the first code-like token in the NFO,
 * filename, or folder name. The metadata editor needs a ranked list of
 * alternatives instead, because a wrong guess means looking up the wrong movie
 * on an external site. Both live here so the two paths cannot drift apart.
 */

export type CodeSource = "nfo" | "title" | "filename" | "folder"

export type CodeCandidate = {
    code: string
    matchedText: string
    source: CodeSource
    pattern: "hyphen" | "space" | "compact"
    confidence: number
    knownLocally: boolean
    reason: string
}

export type CodeKnowledge = {
    /** Codes already present in jav_metadata or library_item, upper case. */
    knownCodes: Set<string>
    /** Letter prefixes seen in local data, e.g. ABP from ABP-123. */
    knownPrefixes: Set<string>
}

/**
 * Normalises a code to the PREFIX-123 form used across the app.
 * "abp123", "ABP 123" and "abp-123" all become "ABP-123".
 */
export const normalizeCode = (value: string) => {
    const compact = value.trim().toUpperCase().replace(/[\s_-]+/g, "")
    const match = compact.match(/^([A-Z]{2,10})(\d{2,5})$/)
    return match ? `${match[1]}-${match[2]}` : value.trim().toUpperCase()
}

/**
 * The original scanner heuristic, kept byte-for-byte compatible with the way
 * library_item.code has been populated so far: first code-like token wins.
 */
export const detectCode = (input: string) => {
    const match = input.toUpperCase().match(/\b([A-Z]{2,10}-?\d{2,5})\b/)
    return match?.[1] ? normalizeCode(match[1]) : null
}

/** Prefix of a normalised code, e.g. "ABP-123" -> "ABP". */
export const codePrefix = (code: string) => normalizeCode(code).split("-")[0] ?? ""

/**
 * Lower-case words that look like a studio prefix when followed by digits:
 * "sexy63606", "part2", "doteis-480". Real codes are either upper case in the
 * file name, or present in local metadata, or a known studio prefix, and those
 * three signals are what the scorer below rewards.
 */
const NOISE_PREFIXES = new Set([
    "part",
    "vol",
    "cd",
    "disc",
    "disk",
    "ep",
    "eps",
    "episode",
    "season",
    "sample",
    "trailer",
    "teaser",
    "scene",
    "clip",
    "leak",
    "uncensored",
    "censored",
    "hd",
    "hevc",
    "avc",
    "xvid",
    "divx",
    "web",
    "webrip",
    "bluray",
    "dvdrip",
    "hdtv",
    "rip",
    "xxx",
    "porn",
    "jav",
    "sex",
    "sexy",
    "movie",
    "video",
    "clip",
    "new",
    "the",
    "and",
    "for",
    "with",
    "from",
    "best",
    "collection",
    "complete",
    "pack",
    "set",
    "boost",
    "kyo",
    "paco",
    "pacopaco",
])

const PATTERNS: Array<{
    pattern: CodeCandidate["pattern"]
    regex: RegExp
    requiresUpperCaseForCompact?: boolean
}> = [
    { pattern: "hyphen", regex: /\b([A-Za-z]{2,6})-(\d{2,5})\b/g },
    { pattern: "space", regex: /\b([A-Za-z]{2,6})[ _](\d{2,5})\b/g },
    { pattern: "compact", regex: /\b([A-Za-z]{2,6})(\d{2,5})\b/g, requiresUpperCaseForCompact: true },
]

const SOURCE_WEIGHT: Record<CodeSource, number> = {
    nfo: 0.12,
    filename: 0.06,
    title: 0.03,
    folder: -0.04,
}

const SOURCE_LABEL: Record<CodeSource, string> = {
    nfo: "the NFO file",
    filename: "the file name",
    title: "the title",
    folder: "the folder name",
}

const scoreCandidate = (
    candidate: Omit<CodeCandidate, "confidence" | "reason" | "knownLocally"> & {
        atStart: boolean
    },
    knowledge: CodeKnowledge
) => {
    const prefix = codePrefix(candidate.code)
    const knownLocally = knowledge.knownCodes.has(candidate.code)
    const knownPrefix = knowledge.knownPrefixes.has(prefix)
    const letters = candidate.matchedText.match(/[A-Za-z]+/)?.[0] ?? ""
    const isUpperCase = letters === letters.toUpperCase()

    let score = 0.05
    const reasons: string[] = []

    if (knownLocally) {
        score += 0.5
        reasons.push("matches a code already in your database")
    } else if (knownPrefix) {
        score += 0.24
        reasons.push(`${prefix} is a studio prefix used by your other files`)
    }

    switch (candidate.pattern) {
        case "hyphen":
            score += 0.16
            break
        case "space":
            score += 0.1
            break
        case "compact":
            break
    }

    if (isUpperCase) {
        score += 0.06
    } else if (candidate.pattern === "compact") {
        // Lower-case compact text is usually a word followed by a number, so it
        // has to earn its place through a known code or prefix.
        score -= 0.04
    }

    if (candidate.atStart) {
        score += 0.04
        reasons.push(`found at the start of ${SOURCE_LABEL[candidate.source]}`)
    } else {
        reasons.push(`found in ${SOURCE_LABEL[candidate.source]}`)
    }

    score += SOURCE_WEIGHT[candidate.source]

    return {
        confidence: Math.max(0.02, Math.min(0.99, Number(score.toFixed(3)))),
        reason: reasons.join(", "),
        knownLocally,
    }
}

/**
 * Extracts every plausible product code from one text field.
 * Noise words are dropped outright; everything else keeps a score so the UI can
 * show "best guess" and "other options" instead of a single unverifiable guess.
 */
const collectFromText = (
    text: string | null | undefined,
    source: CodeSource,
    knowledge: CodeKnowledge
): CodeCandidate[] => {
    if (!text?.trim()) {
        return []
    }

    const candidates: CodeCandidate[] = []

    for (const { pattern, regex, requiresUpperCaseForCompact } of PATTERNS) {
        // A fresh regex per call keeps concurrent callers from sharing lastIndex.
        const scanner = new RegExp(regex.source, regex.flags)
        for (const match of text.matchAll(scanner)) {
            const letters = match[1] ?? ""
            const digits = match[2] ?? ""
            const prefix = letters.toUpperCase()

            if (NOISE_PREFIXES.has(prefix.toLowerCase())) {
                continue
            }

            if (digits.length < 2 || digits.length > 5) {
                continue
            }

            const matchedText = match[0]
            const code = `${prefix}-${digits}`
            const isUpperCase = letters === letters.toUpperCase()

            // Compact matches such as "sexy63606" are only believable when the
            // letters are upper case, or when the prefix is one this library
            // already uses: that keeps "juy262" while dropping "meguri404".
            if (
                requiresUpperCaseForCompact &&
                !isUpperCase &&
                !knowledge.knownCodes.has(code) &&
                !knowledge.knownPrefixes.has(prefix)
            ) {
                continue
            }

            const scored = scoreCandidate(
                {
                    code,
                    matchedText,
                    source,
                    pattern,
                    atStart: (match.index ?? 0) <= 2,
                },
                knowledge
            )

            candidates.push({
                code,
                matchedText,
                source,
                pattern,
                knownLocally: scored.knownLocally,
                confidence: scored.confidence,
                reason: scored.reason,
            })
        }
    }

    return candidates
}

/**
 * Ranked code guesses for an item. Highest confidence first, deduplicated by
 * code so the UI never shows the same candidate twice.
 */
export const inferCodeCandidates = (
    input: {
        filename?: string | null
        title?: string | null
        folderName?: string | null
        nfoCode?: string | null
    },
    knowledge: CodeKnowledge
): CodeCandidate[] => {
    const collected = [
        ...collectFromText(input.nfoCode, "nfo", knowledge),
        ...collectFromText(input.filename, "filename", knowledge),
        ...collectFromText(input.title, "title", knowledge),
        ...collectFromText(input.folderName, "folder", knowledge),
    ]

    // The scanner's original single guess is always kept as a candidate so the
    // editor never hides a code the indexer would have accepted.
    for (const [source, text] of [
        ["nfo", input.nfoCode],
        ["filename", input.filename],
        ["title", input.title],
        ["folder", input.folderName],
    ] as Array<[CodeSource, string | null | undefined]>) {
        const detected = text ? detectCode(text) : null
        if (!detected) {
            continue
        }

        const prefix = codePrefix(detected)
        if (NOISE_PREFIXES.has(prefix.toLowerCase())) {
            continue
        }

        collected.push({
            code: detected,
            matchedText: detected,
            source,
            pattern: "compact",
            knownLocally: knowledge.knownCodes.has(detected),
            confidence: knowledge.knownCodes.has(detected) ? 0.6 : 0.12,
            reason: `the indexer read this code from ${SOURCE_LABEL[source]}`,
        })
    }

    const best = new Map<string, CodeCandidate>()
    for (const candidate of collected) {
        const existing = best.get(candidate.code)
        if (!existing || candidate.confidence > existing.confidence) {
            best.set(candidate.code, candidate)
        }
    }

    return Array.from(best.values()).sort(
        (left, right) =>
            right.confidence - left.confidence ||
            left.code.localeCompare(right.code)
    )
}
