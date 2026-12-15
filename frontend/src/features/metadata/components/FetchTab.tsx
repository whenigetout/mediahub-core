"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import {
    EDITABLE_FIELD_LABELS,
    EDITABLE_FIELD_ORDER,
    EditableField,
    FetchJob,
    LookupCandidate,
    MISSING_FIELD_LABELS,
    MISSING_FIELD_ORDER,
    MetadataDraft,
    MissingField,
    RateLimitOverview,
    candidateToDraft,
    estimateBatchWait,
    isDraftEmpty,
} from "../types"
import { ChipEditor } from "./ChipEditor"

type Props = {
    onItemsChanged: () => void
    /** The live fetch pace, used to say how long a batch will take. */
    rateLimit: RateLimitOverview | null
}

type Override = {
    candidate: LookupCandidate
    draft: MetadataDraft
    applyFields: EditableField[]
}

/** Which "missing" flag tells us a file already has this field. */
const FIELD_MISSING_FLAG: Partial<Record<EditableField, MissingField>> = {
    title: "title",
    code: "code",
    studio: "studio",
    actresses: "actress",
    plot: "plot",
    year: "year",
    runtimeMinutes: "runtime",
    artwork: "thumbnail",
}

const idleJob: FetchJob = {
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
    minConfidence: 0.35,
    includeUnavailable: false,
    includeExcluded: false,
    startedAt: null,
    finishedAt: null,
    currentItem: null,
    error: null,
    proposals: [],
}

const statusStyle = (status: FetchJob["proposals"][number]["status"]) =>
    status === "ready"
        ? styles.badgeOk
        : status === "not-found"
          ? styles.badgeWarn
          : status === "failed"
            ? styles.badgeWarn
            : styles.badge

/**
 * Batch fetch: guess a code for every file that is missing metadata, ask the
 * providers, and show what came back for review.
 *
 * Nothing is written until Apply. Every proposal can be expanded to change the
 * provider or edit the values first, because sources disagree about language and
 * about which fields are worth keeping.
 */
export const FetchTab = ({ onItemsChanged, rateLimit }: Props) => {
    const [missingField, setMissingField] = useState<MissingField>("code")
    const [limit, setLimit] = useState(20)
    const [allFiles, setAllFiles] = useState(false)
    const [checked, setChecked] = useState<string[]>([])
    const [minConfidence, setMinConfidence] = useState(0.35)
    const [includeUnavailable, setIncludeUnavailable] = useState(false)
    const [job, setJob] = useState<FetchJob>(idleJob)
    const [overwriteExisting, setOverwriteExisting] = useState(false)
    const [applyFields, setApplyFields] = useState<EditableField[]>([])
    const [openReview, setOpenReview] = useState<string | null>(null)
    const [overrides, setOverrides] = useState<Record<string, Override>>({})
    const [altCandidates, setAltCandidates] = useState<Record<string, LookupCandidate[]>>({})
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [message, setMessage] = useState("")

    const running = job.status === "queued" || job.status === "running"

    const refreshJob = useCallback(async () => {
        try {
            const current = await metadataApi.fetchJob()
            setJob(current)
        } catch {
            // A failed poll is not worth interrupting the person for.
        }
    }, [])

    useEffect(() => {
        void refreshJob()
    }, [refreshJob])

    useEffect(() => {
        if (!running) {
            return
        }

        const timer = setInterval(() => void refreshJob(), 1500)
        return () => clearInterval(timer)
    }, [running, refreshJob])

    // Before a run, the honest answer is "up to this many files". While it runs,
    // the remaining count converts straight into a wait.
    const plannedItems = allFiles ? 0 : limit
    const startEta = estimateBatchWait(rateLimit, plannedItems)
    const remainingEta = running
        ? estimateBatchWait(rateLimit, Math.max(job.totalItems - job.processedItems, 0))
        : null
    const coolingProviders = (rateLimit?.providers ?? []).filter(
        (provider) => provider.coolingDownUntil
    )

    const start = async () => {
        setBusy(true)
        setError("")
        setMessage("")

        try {
            const started = await metadataApi.startFetch({
                missingField,
                all: allFiles,
                limit,
                minConfidence,
                includeUnavailable,
            })
            setJob(started)
            setOverrides({})
            setAltCandidates({})
            setChecked([])
            setApplyFields(EDITABLE_FIELD_ORDER)
            setMessage(
                started.totalItems
                    ? `Checking ${started.totalItems} file(s) for a ${MISSING_FIELD_LABELS[missingField].toLowerCase()}.`
                    : `No available file is missing ${MISSING_FIELD_LABELS[missingField].toLowerCase()}.`
            )
        } catch (startError) {
            setError(startError instanceof Error ? startError.message : "Could not start.")
        } finally {
            setBusy(false)
        }
    }

    const cancel = async () => {
        setBusy(true)
        try {
            setJob(await metadataApi.cancelFetch())
        } catch {
            setError("Could not cancel the job.")
        } finally {
            setBusy(false)
        }
    }

    const readyProposals = useMemo(
        () => job.proposals.filter((proposal) => proposal.status === "ready"),
        [job.proposals]
    )

    const findOtherSources = async (itemId: string, code: string | null) => {
        setBusy(true)
        setError("")

        try {
            const result = await metadataApi.lookup({ itemId, code: code ?? undefined, refresh: true })
            setAltCandidates((current) => ({ ...current, [itemId]: result.candidates }))
            if (!result.candidates.length) {
                setMessage(
                    result.errors.length
                        ? result.errors
                              .map((entry) => `${entry.providerLabel}: ${entry.message}`)
                              .join(" | ")
                        : `No provider returned metadata for ${result.code}.`
                )
            }
        } catch (lookupError) {
            setError(
                lookupError instanceof Error ? lookupError.message : "Lookup failed."
            )
        } finally {
            setBusy(false)
        }
    }

    const setOverride = (itemId: string, candidate: LookupCandidate) => {
        setOverrides((current) => ({
            ...current,
            [itemId]: {
                candidate,
                draft: candidateToDraft(candidate),
                applyFields:
                    current[itemId]?.applyFields ??
                    EDITABLE_FIELD_ORDER.filter((field) =>
                        isDraftEmpty(candidateToDraft(candidate), field)
                            ? true
                            : false
                    ),
            },
        }))
    }

    const toggleChecked = (itemId: string) =>
        setChecked((current) =>
            current.includes(itemId)
                ? current.filter((entry) => entry !== itemId)
                : [...current, itemId]
        )

    const updateOverrideDraft = (
        itemId: string,
        key: keyof MetadataDraft,
        value: string | string[]
    ) =>
        setOverrides((current) => {
            const existing = current[itemId]
            if (!existing) {
                return current
            }

            return {
                ...current,
                [itemId]: { ...existing, draft: { ...existing.draft, [key]: value } },
            }
        })

    /**
     * Describes what an apply would replace, using the "still missing" list each
     * proposal carries. This is the warning the user sees before a mass write.
     */
    const buildApplyWarning = (targets: typeof readyProposals) => {
        const fields = overwriteExisting
            ? applyFields.length
                ? applyFields
                : EDITABLE_FIELD_ORDER
            : applyFields.length
              ? applyFields
              : EDITABLE_FIELD_ORDER
        const affected = new Map<EditableField, number>()

        for (const proposal of targets) {
            for (const field of fields) {
                const flag = FIELD_MISSING_FLAG[field]
                if (!flag) {
                    continue
                }

                if (!proposal.itemMissingFields.includes(flag)) {
                    affected.set(field, (affected.get(field) ?? 0) + 1)
                }
            }
        }

        const details = [...affected.entries()]
            .sort((left, right) => right[1] - left[1])
            .map(
                ([field, count]) =>
                    `${EDITABLE_FIELD_LABELS[field]} on ${count} file${count === 1 ? "" : "s"}`
            )

        if (!details.length) {
            return `Apply to ${targets.length} file(s)?`
        }

        const verb = overwriteExisting
            ? "will be overwritten:"
            : "already exist and will be skipped:"

        return (
            `Apply to ${targets.length} file(s)?\n\n` +
            `${verb}\n- ${details.join("\n- ")}`
        )
    }

    const apply = async (itemIds?: string[]) => {
        const targets = itemIds
            ? readyProposals.filter((proposal) => itemIds.includes(proposal.itemId))
            : readyProposals

        if (!targets.length) {
            setMessage("Nothing selected has metadata ready to apply.")
            return
        }

        const needsConfirmation =
            targets.length > 1 || (overwriteExisting && applyFields.length > 0)
        if (needsConfirmation && !window.confirm(buildApplyWarning(targets))) {
            return
        }

        setBusy(true)
        setError("")

        try {
            const items = targets
                .map((itemId) => {
                    const override = overrides[itemId.itemId]
                    if (!override) {
                        return { itemId: itemId.itemId }
                    }

                    const draft = override.draft
                    return {
                        itemId: itemId.itemId,
                        candidate: override.candidate,
                        alternativeCandidates: altCandidates[itemId.itemId] ?? [],
                        fields: {
                            title: draft.title.trim() || null,
                            code: draft.code.trim() || null,
                            studio: draft.studio.trim() || null,
                            plot: draft.plot.trim() || null,
                            actresses: draft.actresses,
                            tags: draft.tags,
                            year: draft.year.trim() ? Number.parseInt(draft.year, 10) : null,
                            runtimeMinutes: draft.runtimeMinutes.trim()
                                ? Number.parseInt(draft.runtimeMinutes, 10)
                                : null,
                        },
                        applyFields: override.applyFields,
                    }
                })

            const result = await metadataApi.applyFetch({
                items,
                overwriteExisting,
                applyFields: overwriteExisting ? applyFields : undefined,
            })
            setJob(result.job)
            setMessage(
                `Wrote metadata for ${result.applied.length} file(s)` +
                    (result.skipped.length ? `, skipped ${result.skipped.length}.` : ".")
            )
            setOverrides({})
            onItemsChanged()
        } catch (applyError) {
            setError(applyError instanceof Error ? applyError.message : "Apply failed.")
        } finally {
            setBusy(false)
        }
    }

    const progress = job.totalItems
        ? Math.min(100, Math.round((job.processedItems / job.totalItems) * 100))
        : 0

    return (
        <div>
            <div style={styles.panel}>
                <h3 style={styles.panelTitle}>Fetch metadata for what is missing</h3>
                <p style={styles.panelText}>
                    Each file&apos;s name and title are searched for a product code, the code is
                    looked up on the configured sites, and every result waits for your review.
                </p>

                <div style={styles.fieldGrid}>
                    <div>
                        <label style={styles.fieldLabel}>What is missing</label>
                        <select
                            style={styles.select}
                            value={missingField}
                            onChange={(event) =>
                                setMissingField(event.target.value as MissingField)
                            }
                        >
                            {MISSING_FIELD_ORDER.map((field) => (
                                <option key={field} value={field}>
                                    {MISSING_FIELD_LABELS[field]}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label style={styles.fieldLabel}>How many files</label>
                        <div style={styles.rowTight}>
                            <input
                                style={{
                                    ...styles.input,
                                    ...(allFiles ? styles.disabledButton : {}),
                                }}
                                value={allFiles ? "all" : limit}
                                disabled={allFiles}
                                inputMode="numeric"
                                onChange={(event) =>
                                    setLimit(
                                        Math.max(
                                            1,
                                            Math.min(
                                                5000,
                                                Number.parseInt(event.target.value, 10) || 1
                                            )
                                        )
                                    )
                                }
                            />
                            <label style={{ ...styles.row, fontSize: "12px", whiteSpace: "nowrap" }}>
                                <input
                                    type="checkbox"
                                    checked={allFiles}
                                    onChange={(event) => setAllFiles(event.target.checked)}
                                />
                                everything
                            </label>
                        </div>
                    </div>
                    <div>
                        <label style={styles.fieldLabel}>Minimum code confidence</label>
                        <select
                            style={styles.select}
                            value={minConfidence}
                            onChange={(event) =>
                                setMinConfidence(Number.parseFloat(event.target.value))
                            }
                        >
                            <option value={0.35}>Balanced (0.35)</option>
                            <option value={0.5}>Careful (0.50)</option>
                            <option value={0.65}>Strict (0.65, known codes only)</option>
                            <option value={0.05}>Try everything (0.05)</option>
                        </select>
                    </div>
                </div>

                <label style={{ ...styles.row, fontSize: "13px" }}>
                    <input
                        type="checkbox"
                        checked={includeUnavailable}
                        onChange={(event) => setIncludeUnavailable(event.target.checked)}
                    />
                    Include files that are no longer on disk
                </label>

                <div style={{ ...styles.row, marginTop: "8px" }}>
                    {coolingProviders.length ? (
                        <span style={styles.badgeWarn}>
                            {coolingProviders.map((provider) => provider.label).join(", ")}{" "}
                            {coolingProviders.length === 1 ? "is" : "are"} paused after a rate
                            limit; the other sources are used
                        </span>
                    ) : null}
                    {startEta ? (
                        <span style={styles.itemMeta}>
                            At the current safe pace, up to {limit} file{limit === 1 ? "" : "s"}{" "}
                            take about {startEta.label}. Requests are spaced per source so the
                            sites do not block this IP.
                        </span>
                    ) : null}
                </div>

                <div style={{ ...styles.row, marginTop: "10px" }}>
                    <span style={styles.statLabel}>Quick starts</span>
                    <button
                        type="button"
                        style={styles.ghostButton}
                        onClick={() => {
                            setMissingField("thumbnail")
                            setApplyFields(["artwork"])
                            setOverwriteExisting(false)
                        }}
                        title="Find every file with a code but no artwork and download the cover"
                    >
                        Artwork only
                    </button>
                    <button
                        type="button"
                        style={styles.ghostButton}
                        onClick={() => {
                            setMissingField("code")
                            setApplyFields(["code"])
                            setOverwriteExisting(false)
                        }}
                        title="Find the code for files that have none"
                    >
                        Code only
                    </button>
                    <button
                        type="button"
                        style={styles.ghostButton}
                        onClick={() => {
                            setApplyFields(EDITABLE_FIELD_ORDER)
                            setOverwriteExisting(false)
                        }}
                        title="Fill every empty field from the provider"
                    >
                        Everything missing
                    </button>
                </div>

                <div style={{ ...styles.row, marginTop: "12px" }}>
                    <button
                        type="button"
                        style={{ ...styles.primaryButton, ...(running || busy ? styles.disabledButton : {}) }}
                        disabled={running || busy}
                        onClick={() => void start()}
                    >
                        {running ? "Working..." : "Start fetch"}
                    </button>
                    <button
                        type="button"
                        style={styles.secondaryButton}
                        disabled={!running || busy}
                        onClick={() => void cancel()}
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        style={styles.secondaryButton}
                        onClick={() => void refreshJob()}
                    >
                        Refresh status
                    </button>
                </div>

                <div style={styles.progressTrack}>
                    <div style={{ ...styles.progressFill, width: `${progress}%` }} />
                </div>
                <p style={styles.statusLine}>
                    {job.status === "idle"
                        ? "No fetch has run yet."
                        : `${job.status}: ${job.processedItems} of ${job.totalItems} checked. ` +
                          `Ready ${job.readyCount}, not found ${job.notFoundCount}, ` +
                          `no code ${job.skippedCount}, failed ${job.failedCount}. ` +
                          (job.remainingItems
                              ? `${job.remainingItems} more still missing this field.`
                              : "")}
                    {remainingEta
                        ? ` About ${remainingEta.label} left at the current pace.`
                        : ""}
                </p>
                {job.currentItem ? (
                    <p style={styles.pathLine}>current: {job.currentItem}</p>
                ) : null}
                {job.error ? <p style={styles.errorLine}>{job.error}</p> : null}
                {message ? <p style={styles.statusLine}>{message}</p> : null}
                {error ? <p style={styles.errorLine}>{error}</p> : null}
            </div>

            {readyProposals.length ? (
                <div style={styles.panel}>
                    <h3 style={styles.panelTitle}>Apply</h3>
                    <label style={{ ...styles.row, fontSize: "13px" }}>
                        <input
                            type="checkbox"
                            checked={overwriteExisting}
                            onChange={(event) => setOverwriteExisting(event.target.checked)}
                        />
                        Overwrite values the files already have (off = fill blanks only)
                    </label>

                    {overwriteExisting ? (
                        <div style={{ marginTop: "10px" }}>
                            <label style={styles.fieldLabel}>Fields to write</label>
                            <div style={styles.badgeWrap}>
                                {EDITABLE_FIELD_ORDER.map((field) => (
                                    <button
                                        key={field}
                                        type="button"
                                        style={
                                            applyFields.includes(field)
                                                ? styles.chipActive
                                                : styles.chip
                                        }
                                        onClick={() =>
                                            setApplyFields((current) =>
                                                current.includes(field)
                                                    ? current.filter((entry) => entry !== field)
                                                    : [...current, field]
                                            )
                                        }
                                    >
                                        {EDITABLE_FIELD_LABELS[field]}
                                    </button>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <p style={styles.statusLine}>
                            Only fields that are currently empty on a file are written.
                        </p>
                    )}

                    <div style={{ ...styles.row, marginTop: "12px" }}>
                        <button
                            type="button"
                            style={{ ...styles.primaryButton, ...(busy ? styles.disabledButton : {}) }}
                            disabled={busy}
                            onClick={() => void apply()}
                        >
                            {busy ? "Applying..." : `Apply all ${readyProposals.length} result(s)`}
                        </button>
                        <button
                            type="button"
                            style={
                                checked.length && !busy
                                    ? styles.smallButton
                                    : { ...styles.smallButton, ...styles.disabledButton }
                            }
                            disabled={busy || !checked.length}
                            onClick={() => void apply(checked)}
                        >
                            Apply {checked.length} selected
                        </button>
                        <button
                            type="button"
                            style={styles.ghostButton}
                            onClick={() => setChecked(readyProposals.map((entry) => entry.itemId))}
                        >
                            Select all ready
                        </button>
                        <button
                            type="button"
                            style={styles.ghostButton}
                            onClick={() => setChecked([])}
                        >
                            Clear selection
                        </button>
                    </div>
                    <p style={styles.statusLine}>
                        {checked.length} of {readyProposals.length} ready result(s) selected.
                        Applying asks for confirmation and lists exactly which fields would be
                        replaced.
                    </p>
                </div>
            ) : null}

            <div style={styles.panel}>
                <h3 style={styles.panelTitle}>
                    Results ({job.proposals.length}
                    {job.appliedCount ? `, ${job.appliedCount} applied` : ""})
                </h3>

                {job.proposals.length ? (
                    job.proposals.map((proposal) => {
                        const override = overrides[proposal.itemId]
                        const candidate = override?.candidate ?? proposal.candidate
                        const isOpen = openReview === proposal.itemId
                        const alternates = altCandidates[proposal.itemId] ?? []

                        return (
                            <div key={proposal.itemId} style={styles.card}>
                                <div style={styles.row}>
                                    {proposal.status === "ready" ? (
                                        <input
                                            type="checkbox"
                                            checked={checked.includes(proposal.itemId)}
                                            onChange={() => toggleChecked(proposal.itemId)}
                                            aria-label={"Select " + proposal.filename}
                                        />
                                    ) : null}
                                    <span style={statusStyle(proposal.status)}>
                                        {proposal.status}
                                    </span>
                                    {proposal.applied ? (
                                        <span style={styles.badgeOk}>applied</span>
                                    ) : null}
                                    <strong style={{ fontSize: "13px" }}>
                                        {proposal.chosenCode ?? "no code"}
                                    </strong>
                                    {proposal.codeSource === "existing" ? (
                                        <span style={styles.badge}>code on file</span>
                                    ) : proposal.codeSource === "inferred" ? (
                                        <span style={styles.badgeInfo}>code from file name</span>
                                    ) : null}
                                    {proposal.candidate?.coverUrl ? (
                                        <span style={styles.badgeInfo}>cover</span>
                                    ) : null}
                                    <span style={styles.itemMeta}>{proposal.filename}</span>
                                </div>

                                {(() => {
                                    const alreadyHas = EDITABLE_FIELD_ORDER.filter(
                                        (field) => {
                                            const flag = FIELD_MISSING_FLAG[field]
                                            return (
                                                flag &&
                                                !proposal.itemMissingFields.includes(flag)
                                            )
                                        }
                                    )

                                    return alreadyHas.length ? (
                                        <p style={styles.pathLine}>
                                            already has: {alreadyHas.join(", ")} - these are
                                            skipped unless Overwrite is on
                                        </p>
                                    ) : null
                                })()}

                                {candidate ? (
                                    <div style={{ ...styles.keyValue, marginTop: "8px" }}>
                                        <span style={styles.key}>Source</span>
                                        <span style={styles.value}>
                                            {candidate.providerLabel}
                                            {candidate.language ? ` (${candidate.language})` : ""}
                                        </span>
                                        <span style={styles.key}>Title</span>
                                        <span style={styles.value}>{candidate.title ?? "-"}</span>
                                        <span style={styles.key}>Studio</span>
                                        <span style={styles.value}>{candidate.studio ?? "-"}</span>
                                        <span style={styles.key}>Actresses</span>
                                        <span style={styles.value}>
                                            {candidate.actresses.join(", ") || "-"}
                                        </span>
                                        <span style={styles.key}>Tags</span>
                                        <span style={styles.value}>
                                            {candidate.tags.slice(0, 12).join(", ") || "-"}
                                        </span>
                                    </div>
                                ) : (
                                    <p style={styles.statusLine}>
                                        {proposal.error ?? "No metadata returned."}
                                    </p>
                                )}

                                {proposal.inferredCodes.length ? (
                                    <p style={{ ...styles.pathLine, marginTop: "8px" }}>
                                        guesses:{" "}
                                        {proposal.inferredCodes
                                            .map(
                                                (guess) =>
                                                    `${guess.code} (${Math.round(
                                                        guess.confidence * 100
                                                    )}%)`
                                            )
                                            .join(", ")}
                                    </p>
                                ) : null}

                                <div style={{ ...styles.row, marginTop: "10px" }}>
                                    <button
                                        type="button"
                                        style={styles.ghostButton}
                                        onClick={() =>
                                            setOpenReview(isOpen ? null : proposal.itemId)
                                        }
                                    >
                                        {isOpen ? "Close" : "Review"}
                                    </button>
                                    {candidate ? (
                                        <button
                                            type="button"
                                            style={styles.ghostButton}
                                            disabled={busy}
                                            onClick={() => void apply([proposal.itemId])}
                                        >
                                            Apply this one
                                        </button>
                                    ) : null}
                                    <button
                                        type="button"
                                        style={styles.ghostButton}
                                        disabled={busy}
                                        onClick={() =>
                                            void findOtherSources(
                                                proposal.itemId,
                                                proposal.chosenCode
                                            )
                                        }
                                    >
                                        Find other sources
                                    </button>
                                </div>

                                {isOpen ? (
                                    <div style={{ marginTop: "12px" }}>
                                        {alternates.length ? (
                                            <div style={{ marginBottom: "10px" }}>
                                                <label style={styles.fieldLabel}>
                                                    Use another source
                                                </label>
                                                <div style={styles.badgeWrap}>
                                                    {alternates.map((entry) => (
                                                        <button
                                                            key={entry.provider}
                                                            type="button"
                                                            style={
                                                                candidate?.provider ===
                                                                entry.provider
                                                                    ? styles.chipActive
                                                                    : styles.chip
                                                            }
                                                            onClick={() =>
                                                                setOverride(
                                                                    proposal.itemId,
                                                                    entry
                                                                )
                                                            }
                                                        >
                                                            {entry.providerLabel}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        ) : null}

                                        {override ? (
                                            <>
                                                <div>
                                                    <label style={styles.fieldLabel}>Title</label>
                                                    <input
                                                        style={styles.input}
                                                        value={override.draft.title}
                                                        onChange={(event) =>
                                                            updateOverrideDraft(
                                                                proposal.itemId,
                                                                "title",
                                                                event.target.value
                                                            )
                                                        }
                                                    />
                                                </div>
                                                <div
                                                    style={{
                                                        ...styles.fieldGrid,
                                                        marginTop: "10px",
                                                    }}
                                                >
                                                    <div>
                                                        <label style={styles.fieldLabel}>
                                                            Code
                                                        </label>
                                                        <input
                                                            style={styles.input}
                                                            value={override.draft.code}
                                                            onChange={(event) =>
                                                                updateOverrideDraft(
                                                                    proposal.itemId,
                                                                    "code",
                                                                    event.target.value
                                                                )
                                                            }
                                                        />
                                                    </div>
                                                    <div>
                                                        <label style={styles.fieldLabel}>
                                                            Studio
                                                        </label>
                                                        <input
                                                            style={styles.input}
                                                            value={override.draft.studio}
                                                            onChange={(event) =>
                                                                updateOverrideDraft(
                                                                    proposal.itemId,
                                                                    "studio",
                                                                    event.target.value
                                                                )
                                                            }
                                                        />
                                                    </div>
                                                    <div>
                                                        <label style={styles.fieldLabel}>
                                                            Year
                                                        </label>
                                                        <input
                                                            style={styles.input}
                                                            value={override.draft.year}
                                                            onChange={(event) =>
                                                                updateOverrideDraft(
                                                                    proposal.itemId,
                                                                    "year",
                                                                    event.target.value
                                                                )
                                                            }
                                                        />
                                                    </div>
                                                    <div>
                                                        <label style={styles.fieldLabel}>
                                                            Runtime
                                                        </label>
                                                        <input
                                                            style={styles.input}
                                                            value={
                                                                override.draft.runtimeMinutes
                                                            }
                                                            onChange={(event) =>
                                                                updateOverrideDraft(
                                                                    proposal.itemId,
                                                                    "runtimeMinutes",
                                                                    event.target.value
                                                                )
                                                            }
                                                        />
                                                    </div>
                                                </div>

                                                <ChipEditor
                                                    label="Actresses"
                                                    values={override.draft.actresses}
                                                    onChange={(values) =>
                                                        updateOverrideDraft(
                                                            proposal.itemId,
                                                            "actresses",
                                                            values
                                                        )
                                                    }
                                                />
                                                <ChipEditor
                                                    label="Tags"
                                                    values={override.draft.tags}
                                                    onChange={(values) =>
                                                        updateOverrideDraft(
                                                            proposal.itemId,
                                                            "tags",
                                                            values
                                                        )
                                                    }
                                                />

                                                <div>
                                                    <label style={styles.fieldLabel}>Plot</label>
                                                    <textarea
                                                        style={styles.textarea}
                                                        value={override.draft.plot}
                                                        onChange={(event) =>
                                                            updateOverrideDraft(
                                                                proposal.itemId,
                                                                "plot",
                                                                event.target.value
                                                            )
                                                        }
                                                    />
                                                </div>

                                                <div style={{ marginTop: "10px" }}>
                                                    <label style={styles.fieldLabel}>
                                                        Fields to write for this file
                                                    </label>
                                                    <div style={styles.badgeWrap}>
                                                        {EDITABLE_FIELD_ORDER.map((field) => (
                                                            <button
                                                                key={field}
                                                                type="button"
                                                                style={
                                                                    override.applyFields.includes(
                                                                        field
                                                                    )
                                                                        ? styles.chipActive
                                                                        : styles.chip
                                                                }
                                                                onClick={() =>
                                                                    setOverrides((current) => ({
                                                                        ...current,
                                                                        [proposal.itemId]: {
                                                                            ...override,
                                                                            applyFields:
                                                                                override.applyFields.includes(
                                                                                    field
                                                                                )
                                                                                    ? override.applyFields.filter(
                                                                                          (entry) =>
                                                                                              entry !==
                                                                                              field
                                                                                      )
                                                                                    : [
                                                                                          ...override.applyFields,
                                                                                          field,
                                                                                      ],
                                                                        },
                                                                    }))
                                                                }
                                                            >
                                                                {EDITABLE_FIELD_LABELS[field]}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            </>
                                        ) : (
                                            <p style={styles.statusLine}>
                                                Press &quot;Find other sources&quot; to load editable
                                                values for this file.
                                            </p>
                                        )}
                                    </div>
                                ) : null}
                            </div>
                        )
                    })
                ) : (
                    <p style={styles.panelText}>
                        Nothing to show yet. Press Start fetch to check the files that are
                        missing metadata.
                    </p>
                )}
            </div>
        </div>
    )
}
