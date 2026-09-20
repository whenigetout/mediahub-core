/**
 * Fuzzy grouping for repeatable metadata values.
 *
 * Real libraries accumulate the same person or label under several spellings:
 * "Kimijima Mio" and "Mio Kimijima", "Julia Rocca Julia Rocca" and
 * "Julia Rocca", "Relatives & Family" and "Relatives &amp; Family".
 *
 * Two things make this harder than a Levenshtein comparison:
 *
 * 1. Word order. "Matsushita Saeko" and "Saeko Matsushita" are the same person
 *    but score poorly on edit distance, so token sets are compared first.
 * 2. False friends. "Marina Matsumoto" and "Arisa Matsumoto" are different
 *    people, and "JUL Series" / "JUQ Series" / "JUX Series" are different studio
 *    labels that differ by one letter. Those must not be grouped.
 *
 * That second point is why rules depend on the field: person names tolerate
 * near-misses, while labels (tags, studios) only group on evidence that cannot
 * be coincidental - identical words, or identical words in a different order.
 */

import { decodeEntities } from "./metadata.text"

export type SimilarityProfile = "person" | "label"

export type SimilarityConfidence = "high" | "medium"

export type SimilarityMatch = {
    score: number
    confidence: SimilarityConfidence
    rationale: string
}

export type DuplicateMember = {
    value: string
    count: number
}

export type DuplicateCluster = {
    members: DuplicateMember[]
    totalItems: number
    score: number
    confidence: SimilarityConfidence
    rationale: string
    suggestedTarget: string
    /** A tidy-up of a single value, e.g. a name that repeats itself. */
    cleanupOnly: boolean
}

const MIN_BUCKET_TOKEN_LENGTH = 2
const MAX_BUCKET_SIZE = 150

/**
 * Comparison form: HTML entities decoded, lower case, punctuation removed,
 * parenthetical aliases dropped. "Meguri (Megu Fujiura)" and "Meguri" both become
 * "meguri" because the bracketed part is an alias, not a different person, and
 * "Relatives &amp; Family" collapses onto "Relatives & Family".
 */
export const normalizeValue = (value: string) =>
    decodeEntities(value)
        .toLowerCase()
        .replace(/[\uff08(][^\uff09)]*[\uff09)]/g, " ")
        .replace(/[\u3000]+/g, " ")
        .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()

const tokenize = (value: string) => normalizeValue(value).split(" ").filter(Boolean)

const tokenSignature = (value: string) =>
    Array.from(new Set(tokenize(value))).sort().join(" ")

const isDoubledSequence = (value: string) => {
    const tokens = tokenize(value)
    if (tokens.length < 2 || tokens.length % 2 !== 0) {
        return false
    }

    const half = tokens.length / 2
    return tokens.slice(0, half).join(" ") === tokens.slice(half).join(" ")
}

/** "Julia Rocca Julia Rocca" -> "Julia Rocca" (keeps the original casing). */
const undoubleValue = (value: string) => {
    const words = value.trim().split(/\s+/).filter(Boolean)
    if (words.length < 2 || words.length % 2 !== 0) {
        return null
    }

    const half = words.length / 2
    if (words.slice(0, half).join(" ").toLowerCase() !== words.slice(half).join(" ").toLowerCase()) {
        return null
    }

    return words.slice(0, half).join(" ")
}

const levenshtein = (left: string, right: string) => {
    if (!left.length) return right.length
    if (!right.length) return left.length

    let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
    let current = new Array<number>(right.length + 1)

    for (let i = 1; i <= left.length; i += 1) {
        current[0] = i
        for (let j = 1; j <= right.length; j += 1) {
            current[j] = Math.min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
            )
        }

        const swap = previous
        previous = current
        current = swap
    }

    return previous[right.length] ?? 0
}

const editSimilarity = (left: string, right: string) => {
    const longest = Math.max(left.length, right.length)
    return longest ? 1 - levenshtein(left, right) / longest : 1
}

type Descriptor = {
    value: string
    count: number
    normalized: string
    tokens: string[]
    tokenSet: Set<string>
    signature: string
    firstToken: string
    tidyTarget: string | null
}

const describe = (member: DuplicateMember): Descriptor => {
    const tokens = tokenize(member.value)

    return {
        value: member.value,
        count: member.count,
        normalized: normalizeValue(member.value),
        tokens,
        tokenSet: new Set(tokens),
        signature: tokenSignature(member.value),
        firstToken: tokens[0] ?? "",
        tidyTarget: isDoubledSequence(member.value) ? undoubleValue(member.value) : null,
    }
}

const isSubsetOf = (smaller: Set<string>, larger: Set<string>) => {
    if (smaller.size >= larger.size) {
        return false
    }

    for (const token of smaller) {
        if (!larger.has(token)) {
            return false
        }
    }

    return true
}

const sharedTokenCount = (left: Descriptor, right: Descriptor) => {
    let shared = 0
    for (const token of left.tokenSet) {
        if (right.tokenSet.has(token)) {
            shared += 1
        }
    }

    return shared
}

/**
 * Scores two values and decides whether they are the same thing. `matched` is the
 * only gate the clustering step uses, so a low score can never silently merge two
 * different people or two different studio labels.
 */
const compareDescriptors = (
    left: Descriptor,
    right: Descriptor,
    profile: SimilarityProfile
): SimilarityMatch & { matched: boolean } => {
    if (!left.normalized || !right.normalized) {
        return { score: 0, confidence: "medium", rationale: "", matched: false }
    }

    if (left.normalized === right.normalized) {
        return {
            score: 1,
            confidence: "high",
            rationale: "same value apart from punctuation, case, or HTML entities",
            matched: true,
        }
    }

    if (left.signature === right.signature) {
        return {
            score: 0.97,
            confidence: "high",
            rationale: "same words in a different order",
            matched: true,
        }
    }

    // Everything below relies on a near-miss, which is only trustworthy for
    // person names. For labels the words must match exactly, so stop here.
    if (profile === "label") {
        return { score: 0, confidence: "medium", rationale: "", matched: false }
    }

    if (
        (left.tidyTarget && normalizeValue(left.tidyTarget) === right.normalized) ||
        (right.tidyTarget && normalizeValue(right.tidyTarget) === left.normalized)
    ) {
        return {
            score: 0.96,
            confidence: "high",
            rationale: "the value repeats itself",
            matched: true,
        }
    }

    const smaller = left.tokenSet.size <= right.tokenSet.size ? left : right
    const larger = smaller === left ? right : left
    if (smaller.tokenSet.size >= 2 && isSubsetOf(smaller.tokenSet, larger.tokenSet)) {
        return {
            score: 0.93,
            confidence: "high",
            rationale: `"${smaller.value}" is fully contained in "${larger.value}"`,
            matched: true,
        }
    }

    const base = editSimilarity(left.normalized, right.normalized)
    const shared = sharedTokenCount(left, right)

    if (base >= 0.9) {
        return {
            score: Math.min(0.95, base + 0.02),
            confidence: "high",
            rationale: "names differ by only a few letters",
            matched: true,
        }
    }

    const sameFirstToken =
        left.firstToken.length >= 2 && left.firstToken === right.firstToken

    if (sameFirstToken && base >= 0.85) {
        return {
            score: base + 0.04,
            confidence: base >= 0.88 ? "high" : "medium",
            rationale: `same first word with a similar spelling (${Math.round(
                base * 100
            )}% letter match)`,
            matched: true,
        }
    }

    if (sameFirstToken && base >= 0.8) {
        return {
            score: base + 0.02,
            confidence: "medium",
            rationale: `same first word, ${Math.round(base * 100)}% letter match`,
            matched: true,
        }
    }

    if (shared >= 2 && base >= 0.85) {
        return {
            score: base,
            confidence: "medium",
            rationale: `${shared} shared words with a similar spelling`,
            matched: true,
        }
    }

    return { score: base, confidence: "medium", rationale: "", matched: false }
}

/** Public wrapper, mostly handy for probing the rules from a script. */
export const compareValues = (
    left: string,
    right: string,
    profile: SimilarityProfile = "person"
) => compareDescriptors(describe({ value: left, count: 1 }), describe({ value: right, count: 1 }), profile)

/** "&amp;" and friends are import leftovers, never the spelling to keep. */
const hasHtmlEntity = (value: string) =>
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/.test(value)

const pickSuggestedTarget = (members: DuplicateMember[]) =>
    [...members].sort((left, right) => {
        // Order matters: a tidy spelling beats a more common but broken one, so
        // merging "Relatives &amp; Family" into "Relatives & Family" is the
        // suggestion rather than the other way round. Only then do counts decide.
        const leftEscaped = hasHtmlEntity(left.value) ? 1 : 0
        const rightEscaped = hasHtmlEntity(right.value) ? 1 : 0
        if (leftEscaped !== rightEscaped) {
            return leftEscaped - rightEscaped
        }

        const leftDoubled = isDoubledSequence(left.value) ? 1 : 0
        const rightDoubled = isDoubledSequence(right.value) ? 1 : 0
        if (leftDoubled !== rightDoubled) {
            return leftDoubled - rightDoubled
        }

        if (right.count !== left.count) {
            return right.count - left.count
        }

        if (normalizeValue(left.value).length !== normalizeValue(right.value).length) {
            return normalizeValue(left.value).length - normalizeValue(right.value).length
        }

        return left.value.localeCompare(right.value)
    })[0]?.value ?? ""

const pairKey = (left: string, right: string) =>
    left <= right ? `${left}\u0000${right}` : `${right}\u0000${left}`

/**
 * Groups values the scorer considers the same thing.
 *
 * Values sharing a token set are bucketed, so the comparison stays close to
 * linear on a library with thousands of names instead of running every value
 * against every other value.
 */
export const buildDuplicateClusters = (
    values: DuplicateMember[],
    options?: {
        threshold?: number
        maxValues?: number
        maxGroups?: number
        profile?: SimilarityProfile
    }
): DuplicateCluster[] => {
    const threshold = options?.threshold ?? 0.86
    const maxValues = options?.maxValues ?? 5000
    const maxGroups = options?.maxGroups ?? 40
    const profile = options?.profile ?? "person"

    const descriptors = values
        .filter(
            (entry) =>
                entry.value.trim() && normalizeValue(entry.value).length >= 3
        )
        .slice(0, maxValues)
        .map(describe)

    const parent = new Map<string, string>()
    const find = (value: string): string => {
        const current = parent.get(value) ?? value
        if (current === value) {
            parent.set(value, value)
            return value
        }

        const root = find(current)
        parent.set(value, root)
        return root
    }

    const union = (left: string, right: string) => {
        const leftRoot = find(left)
        const rightRoot = find(right)
        if (leftRoot !== rightRoot) {
            parent.set(rightRoot, leftRoot)
        }
    }

    const evidence = new Map<string, SimilarityMatch>()

    const consider = (left: Descriptor, right: Descriptor) => {
        const comparison = compareDescriptors(left, right, profile)
        if (!comparison.matched || comparison.score < threshold) {
            return
        }

        union(left.value, right.value)
        const key = pairKey(left.value, right.value)
        const existing = evidence.get(key)
        if (!existing || comparison.score > existing.score) {
            evidence.set(key, comparison)
        }
    }

    const bucketBy = (key: (descriptor: Descriptor) => string) => {
        const buckets = new Map<string, Descriptor[]>()
        for (const descriptor of descriptors) {
            const bucketKey = key(descriptor)
            if (!bucketKey) {
                continue
            }

            const bucket = buckets.get(bucketKey)
            if (bucket) {
                bucket.push(descriptor)
            } else {
                buckets.set(bucketKey, [descriptor])
            }
        }

        return buckets
    }

    // Rule 1: identical token sets, i.e. the same words in any order or with any
    // punctuation. Grouping by signature finds these without a pairwise pass.
    for (const bucket of bucketBy((descriptor) => descriptor.signature).values()) {
        if (bucket.length < 2) {
            continue
        }

        for (let i = 0; i < bucket.length; i += 1) {
            for (let j = i + 1; j < bucket.length; j += 1) {
                consider(bucket[i], bucket[j])
            }
        }
    }

    // Rule 2: near-misses, which only ever fire for the person profile and only
    // between values that share a word.
    if (profile === "person") {
        const compared = new Set<string>()

        const tokenBuckets = new Map<string, Descriptor[]>()
        for (const descriptor of descriptors) {
            for (const token of descriptor.tokenSet) {
                if (token.length < MIN_BUCKET_TOKEN_LENGTH) {
                    continue
                }

                const bucket = tokenBuckets.get(token)
                if (bucket) {
                    bucket.push(descriptor)
                } else {
                    tokenBuckets.set(token, [descriptor])
                }
            }
        }

        for (const bucket of tokenBuckets.values()) {
            if (bucket.length < 2 || bucket.length > MAX_BUCKET_SIZE) {
                continue
            }

            for (let i = 0; i < bucket.length; i += 1) {
                for (let j = i + 1; j < bucket.length; j += 1) {
                    const key = pairKey(bucket[i].value, bucket[j].value)
                    if (compared.has(key)) {
                        continue
                    }

                    compared.add(key)
                    consider(bucket[i], bucket[j])
                }
            }
        }
    }

    const grouped = new Map<string, Descriptor[]>()
    for (const descriptor of descriptors) {
        const root = find(descriptor.value)
        const bucket = grouped.get(root)
        if (bucket) {
            bucket.push(descriptor)
        } else {
            grouped.set(root, [descriptor])
        }
    }

    const clusters: DuplicateCluster[] = []

    for (const members of grouped.values()) {
        if (members.length < 2) {
            continue
        }

        members.sort((left, right) => right.count - left.count)

        let best: SimilarityMatch | null = null
        for (let i = 0; i < members.length; i += 1) {
            for (let j = i + 1; j < members.length; j += 1) {
                const match = evidence.get(pairKey(members[i].value, members[j].value))
                if (match && (!best || match.score > best.score)) {
                    best = match
                }
            }
        }

        const memberList = members.map(({ value, count }) => ({ value, count }))

        clusters.push({
            members: memberList.slice(0, 20),
            totalItems: memberList.reduce((total, member) => total + member.count, 0),
            score: Number((best?.score ?? threshold).toFixed(3)),
            confidence: best?.confidence ?? "medium",
            rationale: best?.rationale ?? "similar values",
            suggestedTarget: pickSuggestedTarget(memberList),
            cleanupOnly: false,
        })
    }

    // Rule 3: values that repeat themselves and have no counterpart to merge
    // with still deserve a one-click rename ("Julia Rocca Julia Rocca").
    const clusteredValues = new Set(
        clusters.flatMap((cluster) => cluster.members.map((member) => member.value))
    )

    for (const descriptor of descriptors) {
        if (!descriptor.tidyTarget || clusteredValues.has(descriptor.value)) {
            continue
        }

        clusters.push({
            members: [{ value: descriptor.value, count: descriptor.count }],
            totalItems: descriptor.count,
            score: 0.99,
            confidence: "high",
            rationale: `the value repeats itself; "${descriptor.tidyTarget}" is the tidy form`,
            suggestedTarget: descriptor.tidyTarget,
            cleanupOnly: true,
        })
    }

    return clusters
        .sort(
            (left, right) =>
                right.totalItems - left.totalItems ||
                right.score - left.score ||
                left.suggestedTarget.localeCompare(right.suggestedTarget)
        )
        .slice(0, maxGroups)
}
