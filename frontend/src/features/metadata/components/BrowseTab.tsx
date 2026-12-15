"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import {
    BrowseRequest,
    ItemListResponse,
    MISSING_FIELD_LABELS,
    MISSING_FIELD_ORDER,
    MetadataItem,
    MissingField,
    RateLimitOverview,
    SelectionJob,
    SelectionOperation,
    SelectionResultStatus,
    estimateBatchWait,
} from "../types"
import { EditorPanel } from "./EditorPanel"

type Props = {
    summaryRefreshKey: number
    onItemsChanged: () => void
    /** A filter pushed in by the counts section, e.g. "missing artwork". */
    request: BrowseRequest | null
    /** The live fetch pace, used to say how long a selection will take. */
    rateLimit: RateLimitOverview | null
}

const SORT_OPTIONS: Array<{ value: string; label: string }> = [
    { value: "incomplete", label: "Fewest fields missing" },
    { value: "recent", label: "Recently scanned" },
    { value: "edited", label: "Recently edited" },
    { value: "title", label: "Title" },
    { value: "code", label: "Code" },
    { value: "year", label: "Year" },
]

const PAGE_SIZE_OPTIONS = [25, 50, 100, 200]
const DEFAULT_PAGE_SIZE = 25
const PAGE_SIZE_STORAGE_KEY = "mediahub.metadata.pageSize"

const SELECTION_STATUS_LABELS: Record<SelectionResultStatus, string> = {
    saved: "saved",
    skipped: "skipped",
    "already-has": "already has it",
    "no-code": "no code",
    "not-found": "not found",
    failed: "failed",
}

/**
 * Filter the library down to what needs work, then fix it one file or one
 * selection at a time.
 *
 * The selection toolbar carries the mass actions: read the code off the file
 * name (no network, only onto files that have no code), fetch a cover, fill every
 * empty field from the sources, and mark a row as not JAV. The first three are
 * safe by default - they touch only what is missing - and replacing a value that
 * already exists takes the explicit overwrite switch. Anything that writes asks
 * for confirmation first.
 */
export const BrowseTab = ({
    summaryRefreshKey,
    onItemsChanged,
    request,
    rateLimit,
}: Props) => {
    const [query, setQuery] = useState("")
    const [debouncedQuery, setDebouncedQuery] = useState("")
    const [missing, setMissing] = useState<MissingField[]>([])
    const [missingMode, setMissingMode] = useState<"any" | "all">("any")
    const [status, setStatus] = useState<"all" | "missing" | "partial">("all")
    const [sort, setSort] = useState("incomplete")
    const [page, setPage] = useState(1)
    const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
    const [includeUnavailable, setIncludeUnavailable] = useState(false)
    const [excluded, setExcluded] = useState<"hide" | "only" | "include">("hide")
    const [possibleNonJav, setPossibleNonJav] = useState(false)
    const [data, setData] = useState<ItemListResponse | null>(null)
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [selected, setSelected] = useState<MetadataItem | null>(null)
    const [checked, setChecked] = useState<string[]>([])
    const [loading, setLoading] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [message, setMessage] = useState("")
    const [selectionJob, setSelectionJob] = useState<SelectionJob | null>(null)
    const [overwriteExisting, setOverwriteExisting] = useState(false)
    const [jobBusy, setJobBusy] = useState(false)

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedQuery(query), 300)
        return () => clearTimeout(timer)
    }, [query])

    // Per-page size is a personal preference, so it outlives a reload. It is
    // read after mount so the server-rendered HTML matches the first paint.
    useEffect(() => {
        const stored = Number.parseInt(
            window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY) ?? "",
            10
        )
        if (PAGE_SIZE_OPTIONS.includes(stored)) {
            setPageSize(stored)
            setPage(1)
        }
    }, [])

    // A request from the counts section replaces the filters outright.
    useEffect(() => {
        if (!request) {
            return
        }

        setMissing(request.missing)
        setMissingMode(request.missingMode ?? "any")
        setExcluded(request.excluded ?? "hide")
        setPossibleNonJav(Boolean(request.possibleNonJav))
        setIncludeUnavailable(Boolean(request.includeUnavailable))
        setStatus("all")
        setPage(1)
        setChecked([])
        setMessage("")
    }, [request])

    const loadItems = useCallback(async () => {
        setLoading(true)
        setError("")

        try {
            const result = await metadataApi.items({
                q: debouncedQuery,
                missing,
                missingMode,
                status,
                sort,
                limit: pageSize,
                offset: (page - 1) * pageSize,
                includeUnavailable,
                excluded,
                possibleNonJav,
            })
            setData(result)
            setSelectedId((current) => {
                if (current && result.items.some((item) => item.id === current)) {
                    return current
                }

                return result.items[0]?.id ?? null
            })
            setChecked((current) =>
                current.filter((id) => result.items.some((item) => item.id === id))
            )
        } catch (loadError) {
            setError(loadError instanceof Error ? loadError.message : "Could not load items.")
        } finally {
            setLoading(false)
        }
    }, [
        debouncedQuery,
        missing,
        missingMode,
        status,
        sort,
        page,
        pageSize,
        includeUnavailable,
        excluded,
        possibleNonJav,
    ])

    useEffect(() => {
        void loadItems()
    }, [loadItems, summaryRefreshKey])

    const selectionRunning =
        selectionJob?.status === "running" || selectionJob?.status === "queued"

    const refreshSelectionJob = useCallback(async () => {
        try {
            const current = await metadataApi.selectionJob()
            setSelectionJob(current.jobId === "idle" ? null : current)
        } catch {
            // A failed poll is not worth interrupting the person for.
        }
    }, [])

    useEffect(() => {
        void refreshSelectionJob()
    }, [refreshSelectionJob])

    useEffect(() => {
        if (!selectionRunning) {
            return
        }

        const timer = setInterval(() => void refreshSelectionJob(), 1500)
        return () => clearInterval(timer)
    }, [selectionRunning, refreshSelectionJob])

    // When a selection job finishes, reload the list and refresh the counts once.
    const lastSelectionStatus = useRef(selectionJob?.status ?? "idle")
    useEffect(() => {
        const status = selectionJob?.status
        if (!status) {
            lastSelectionStatus.current = "idle"
            return
        }

        const wasRunning =
            lastSelectionStatus.current === "running" ||
            lastSelectionStatus.current === "queued"
        lastSelectionStatus.current = status

        if (
            wasRunning &&
            (status === "completed" || status === "failed" || status === "cancelled")
        ) {
            setChecked([])
            void loadItems()
            onItemsChanged()
        }
    }, [selectionJob, loadItems, onItemsChanged])

    // Keep the editor pointed at the freshest copy of the selected row.
    useEffect(() => {
        if (!selectedId) {
            setSelected(null)
            return
        }

        const fromList = data?.items.find((item) => item.id === selectedId)
        if (fromList) {
            setSelected(fromList)
            return
        }

        let cancelled = false
        void metadataApi
            .item(selectedId)
            .then((item) => {
                if (!cancelled) {
                    setSelected(item)
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setSelected(null)
                }
            })

        return () => {
            cancelled = true
        }
    }, [selectedId, data])

    const toggleMissing = (field: MissingField) => {
        setPage(1)
        setPossibleNonJav(false)
        setMissing((current) =>
            current.includes(field)
                ? current.filter((entry) => entry !== field)
                : [...current, field]
        )
    }

    const toggleChecked = (id: string) =>
        setChecked((current) =>
            current.includes(id)
                ? current.filter((entry) => entry !== id)
                : [...current, id]
        )

    const pageIds = data?.items.map((item) => item.id) ?? []
    const allChecked = pageIds.length > 0 && pageIds.every((id) => checked.includes(id))

    const handleSaved = (updated: MetadataItem) => {
        setSelected(updated)
        setData((current) =>
            current
                ? {
                      ...current,
                      items: current.items.map((item) =>
                          item.id === updated.id ? { ...item, ...updated } : item
                      ),
                  }
                : current
        )
        onItemsChanged()
    }

    const checkedItems = (data?.items ?? []).filter((item) => checked.includes(item.id))
    const checkedWithCode = checkedItems.filter((item) => item.code).length
    const checkedWithGuess = checkedItems.filter(
        (item) => !item.code && item.inferredCodes.length > 0
    ).length
    const checkedWithoutCode = checkedItems.length - checkedWithCode
    const checkedWithArtwork = checkedItems.filter((item) => item.thumbnailPath).length
    const checkedMissingArtwork = checkedItems.length - checkedWithArtwork
    // How long the ticked rows will take at the pace the backend is using now.
    const selectionEta = estimateBatchWait(rateLimit, checked.length)
    const remainingEta = selectionJob
        ? estimateBatchWait(
              rateLimit,
              Math.max(selectionJob.totalItems - selectionJob.processedItems, 0)
          )
        : null

    const markExcluded = async (excludedValue: boolean) => {
        if (!checked.length) {
            return
        }

        if (excludedValue && checkedWithCode > 0) {
            const confirmed = window.confirm(
                `${checkedWithCode} of the ${checked.length} selected files already have a JAV code. ` +
                    "They will be hidden from search and from every fetch until you unmark them. Continue?"
            )
            if (!confirmed) {
                return
            }
        }

        setBusy(true)
        setError("")

        try {
            const result = await metadataApi.exclude({
                itemIds: checked,
                excluded: excludedValue,
            })
            setMessage(
                excludedValue
                    ? `Marked ${result.updatedItems} file(s) as not JAV. They no longer appear in search or fetch.`
                    : `Returned ${result.updatedItems} file(s) to the library.`
            )
            setChecked([])
            await loadItems()
            onItemsChanged()
        } catch (actionError) {
            setError(
                actionError instanceof Error ? actionError.message : "The update failed."
            )
        } finally {
            setBusy(false)
        }
    }

    const extractCodes = async () => {
        if (!checked.length) {
            return
        }

        if (checkedWithoutCode === 0) {
            setMessage(
                `All ${checked.length} selected file(s) already have a code in their metadata, ` +
                    "so there is nothing to extract. Extract codes only writes onto files that " +
                    "have no code yet; use Fetch artwork or Fetch all missing metadata for the rest."
            )
            return
        }

        if (checkedWithGuess === 0) {
            setMessage(
                `${checkedWithoutCode} selected file(s) have no code, but none of them has a ` +
                    "readable code in its name or title, so there is nothing to extract."
            )
            return
        }

        const confirmed = window.confirm(
            `Write the code found in the file name or title onto ${checkedWithGuess} of the ` +
                `${checked.length} selected file(s)?\n\n` +
                `${checkedWithCode} already have a code and will be left untouched.\n\n` +
                checkedItems
                    .filter((item) => !item.code && item.inferredCodes.length)
                    .slice(0, 8)
                    .map(
                        (item) =>
                            `${item.inferredCodes[0].code}  <-  ${item.filename.slice(0, 60)}`
                    )
                    .join("\n") +
                (checkedWithGuess > 8 ? `\n... and ${checkedWithGuess - 8} more` : "") +
                "\n\nFiles that already have a code, and files with no readable code, are skipped."
        )
        if (!confirmed) {
            return
        }

        setBusy(true)
        setError("")
        setMessage("")

        try {
            const result = await metadataApi.applyCodes({
                itemIds: checked,
                minConfidence: 0.6,
            })
            const alreadyHadACode = result.skipped.filter((entry) =>
                /already has a code/i.test(entry.reason)
            ).length
            const noReadableCode = result.skipped.length - alreadyHadACode
            setMessage(
                `Wrote ${result.updatedItems} code(s).` +
                    (result.skipped.length
                        ? ` Skipped ${result.skipped.length} (${alreadyHadACode} already had a code, ` +
                          `${noReadableCode} had no readable code).`
                        : "") +
                    " Files with a new code are now searchable by code and ready for a fetch."
            )
            setChecked([])
            await loadItems()
            onItemsChanged()
        } catch (actionError) {
            setError(
                actionError instanceof Error ? actionError.message : "The update failed."
            )
        } finally {
            setBusy(false)
        }
    }

    const changePageSize = (value: number) => {
        setPageSize(value)
        setPage(1)

        try {
            window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(value))
        } catch {
            // Private mode or a full quota: the choice simply will not persist.
        }
    }

    const startSelection = async (operation: SelectionOperation) => {
        if (!checked.length || selectionRunning || jobBusy) {
            return
        }

        if (operation === "artwork") {
            if (!overwriteExisting && checkedMissingArtwork === 0) {
                setMessage(
                    `All ${checked.length} selected file(s) already have artwork. Tick ` +
                        '"Replace existing artwork" to download new covers for them.'
                )
                return
            }

            const lines = [
                `Fetch artwork for ${checked.length} selected file(s)?`,
                "",
                overwriteExisting
                    ? `Overwrite is on: ${checkedWithArtwork} already have artwork that will be replaced.`
                    : `${checkedMissingArtwork} have no artwork and will be fetched; ` +
                      `${checkedWithArtwork} already have artwork and are skipped.`,
                `${checkedWithCode} have a stored code and ${checkedWithGuess} more can use a ` +
                    "code read from the file name. Files with neither are skipped.",
                ...(selectionEta
                    ? [`At the current pace this takes about ${selectionEta.label}.`]
                    : []),
            ]
            if (!window.confirm(lines.join("\n"))) {
                return
            }
        } else {
            const lines = [
                `Fetch all missing metadata for ${checked.length} selected file(s)?`,
                "",
                overwriteExisting
                    ? "Overwrite is on: fields and artwork that already exist will be replaced."
                    : "Only empty fields are filled. Values a file already has, including its " +
                      "artwork, are left alone.",
                `${checkedWithCode} have a stored code and ${checkedWithGuess} more can use a ` +
                    "code read from the file name. Files with neither are skipped.",
                "",
                ...(selectionEta
                    ? [`At the current pace this takes about ${selectionEta.label}.`, ""]
                    : []),
                "The job runs in the background; progress appears below.",
            ]
            if (!window.confirm(lines.join("\n"))) {
                return
            }
        }

        setJobBusy(true)
        setError("")
        setMessage("")

        try {
            const started = await metadataApi.startSelection({
                itemIds: checked,
                operation,
                overwriteExisting,
            })
            lastSelectionStatus.current = started.status
            setSelectionJob(started)
            setMessage(
                started.totalItems
                    ? `${
                          operation === "artwork" ? "Fetching artwork for" : "Fetching metadata for"
                      } ${started.totalItems} file(s). Progress appears below; nothing else is blocked.`
                    : "There was nothing to do for that selection."
            )
        } catch (actionError) {
            setError(
                actionError instanceof Error ? actionError.message : "The job could not start."
            )
        } finally {
            setJobBusy(false)
        }
    }

    const cancelSelection = async () => {
        setJobBusy(true)

        try {
            setSelectionJob(await metadataApi.cancelSelection())
        } catch {
            setError("Could not cancel the job.")
        } finally {
            setJobBusy(false)
        }
    }

    const total = data?.total ?? 0
    const pageCount = Math.max(1, Math.ceil(total / pageSize))
    const summary = data?.librarySummary

    return (
        <div style={styles.layout}>
            <div>
                <div style={styles.panel}>
                    <h3 style={styles.panelTitle}>Find files to fix</h3>
                    <p style={styles.panelText}>
                        Pick any combination of missing fields. &quot;Any&quot; finds files
                        missing at least one of them.
                    </p>

                    <div style={styles.rowTight}>
                        <input
                            style={styles.input}
                            value={query}
                            onChange={(event) => {
                                setQuery(event.target.value)
                                setPage(1)
                            }}
                            placeholder="Search title, code, actress, file name..."
                        />
                        <button
                            type="button"
                            style={styles.secondaryButton}
                            onClick={() => void loadItems()}
                        >
                            Refresh
                        </button>
                    </div>

                    <div style={{ ...styles.badgeWrap, marginTop: "12px" }}>
                        {MISSING_FIELD_ORDER.map((field) => (
                            <button
                                key={field}
                                type="button"
                                style={
                                    missing.includes(field) ? styles.chipActive : styles.chip
                                }
                                onClick={() => toggleMissing(field)}
                                title={
                                    summary
                                        ? `${summary.missing[field]} of ${summary.totalItems} items`
                                        : undefined
                                }
                            >
                                {MISSING_FIELD_LABELS[field]}
                                {summary ? ` (${summary.missing[field]})` : ""}
                            </button>
                        ))}
                        <button
                            type="button"
                            style={possibleNonJav ? styles.chipActive : styles.chip}
                            title="Files with no code at all: the likely non-JAV imports"
                            onClick={() => {
                                setPage(1)
                                setMissing([])
                                setExcluded("hide")
                                setPossibleNonJav((current) => !current)
                            }}
                        >
                            No code (likely not JAV)
                            {summary ? ` (${summary.possibleNonJavItems})` : ""}
                        </button>
                    </div>

                    <div style={{ ...styles.fieldGrid, marginTop: "12px" }}>
                        <div>
                            <label style={styles.fieldLabel}>Match</label>
                            <select
                                style={styles.select}
                                value={missingMode}
                                onChange={(event) => {
                                    setMissingMode(event.target.value as "any" | "all")
                                    setPage(1)
                                }}
                            >
                                <option value="any">Any selected field</option>
                                <option value="all">All selected fields</option>
                            </select>
                        </div>
                        <div>
                            <label style={styles.fieldLabel}>Metadata status</label>
                            <select
                                style={styles.select}
                                value={status}
                                onChange={(event) => {
                                    setStatus(
                                        event.target.value as "all" | "missing" | "partial"
                                    )
                                    setPage(1)
                                }}
                            >
                                <option value="all">Any</option>
                                <option value="missing">Missing</option>
                                <option value="partial">Partial</option>
                            </select>
                        </div>
                        <div>
                            <label style={styles.fieldLabel}>Not JAV videos</label>
                            <select
                                style={styles.select}
                                value={excluded}
                                onChange={(event) => {
                                    setExcluded(
                                        event.target.value as "hide" | "only" | "include"
                                    )
                                    setPage(1)
                                }}
                            >
                                <option value="hide">Hidden (default)</option>
                                <option value="only">Only marked videos</option>
                                <option value="include">Include them</option>
                            </select>
                        </div>
                        <div>
                            <label style={styles.fieldLabel}>Sort</label>
                            <select
                                style={styles.select}
                                value={sort}
                                onChange={(event) => {
                                    setSort(event.target.value)
                                    setPage(1)
                                }}
                            >
                                {SORT_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <label style={{ ...styles.row, marginTop: "10px", fontSize: "13px" }}>
                        <input
                            type="checkbox"
                            checked={includeUnavailable}
                            onChange={(event) => {
                                setIncludeUnavailable(event.target.checked)
                                setPage(1)
                            }}
                        />
                        Include files that are no longer on disk
                    </label>

                    <p style={styles.statusLine}>
                        {loading
                            ? "Loading..."
                            : `${total} item${total === 1 ? "" : "s"} match${
                                  summary
                                      ? ` out of ${summary.totalItems - summary.excludedItems} in the library`
                                      : ""
                              }.`}
                    </p>
                    {message ? <p style={styles.statusLine}>{message}</p> : null}
                    {error ? <p style={styles.errorLine}>{error}</p> : null}
                </div>

                <div style={styles.panel}>
                    <div style={styles.row}>
                        <button
                            type="button"
                            style={
                                page <= 1
                                    ? { ...styles.secondaryButton, ...styles.disabledButton }
                                    : styles.secondaryButton
                            }
                            disabled={page <= 1}
                            onClick={() => setPage((current) => Math.max(1, current - 1))}
                        >
                            Previous
                        </button>
                        <span style={styles.statLabel}>
                            page {page} of {pageCount}
                        </span>
                        <button
                            type="button"
                            style={
                                page >= pageCount
                                    ? { ...styles.secondaryButton, ...styles.disabledButton }
                                    : styles.secondaryButton
                            }
                            disabled={page >= pageCount}
                            onClick={() => setPage((current) => current + 1)}
                        >
                            Next
                        </button>
                        <button
                            type="button"
                            style={styles.ghostButton}
                            disabled={!pageIds.length}
                            onClick={() =>
                                setChecked(
                                    allChecked
                                        ? []
                                        : Array.from(new Set([...checked, ...pageIds]))
                                )
                            }
                        >
                            {allChecked ? "Clear this page" : "Select this page"}
                        </button>
                        <label
                            style={{
                                ...styles.row,
                                fontSize: "12px",
                                marginLeft: "auto",
                                color: "#94a3b8",
                            }}
                        >
                            Per page
                            <select
                                style={{ ...styles.select, width: "auto" }}
                                value={pageSize}
                                onChange={(event) =>
                                    changePageSize(
                                        Number.parseInt(event.target.value, 10)
                                    )
                                }
                            >
                                {PAGE_SIZE_OPTIONS.map((size) => (
                                    <option key={size} value={size}>
                                        {size}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </div>

                    {checked.length ? (
                        <div style={{ ...styles.warningBox, background: "rgba(2, 132, 199, 0.16)", color: "#bae6fd" }}>
                            <div style={styles.row}>
                                <strong>{checked.length} selected</strong>
                                <span style={styles.itemMeta}>
                                    {checkedWithCode} with a code, {checkedWithGuess} with a
                                    code guess, {checkedWithArtwork} with artwork
                                </span>
                            </div>

                            <div style={{ ...styles.row, marginTop: "10px" }}>
                                <button
                                    type="button"
                                    style={styles.smallButton}
                                    disabled={busy || jobBusy || selectionRunning}
                                    onClick={() => void extractCodes()}
                                    title={
                                        "Writes the code read from the file name or title onto the " +
                                        "selected files that have no code. Files that already have a " +
                                        "code in their metadata are left untouched."
                                    }
                                >
                                    Extract codes
                                </button>
                                <span style={styles.statHint}>
                                    writes only onto files with no code (
                                    {checkedWithoutCode} of {checked.length})
                                </span>
                            </div>

                            <div style={{ ...styles.row, marginTop: "10px" }}>
                                <button
                                    type="button"
                                    style={{
                                        ...styles.primaryButton,
                                        ...(jobBusy || selectionRunning
                                            ? styles.disabledButton
                                            : {}),
                                    }}
                                    disabled={jobBusy || selectionRunning}
                                    onClick={() => void startSelection("metadata")}
                                    title={
                                        "Look the code up and fill every empty field, including " +
                                        "artwork. Existing values are kept unless overwrite is on."
                                    }
                                >
                                    {selectionRunning && selectionJob?.operation === "metadata"
                                        ? "Fetching..."
                                        : "Fetch all missing metadata"}
                                </button>
                                <button
                                    type="button"
                                    style={{
                                        ...styles.secondaryButton,
                                        ...(jobBusy || selectionRunning
                                            ? styles.disabledButton
                                            : {}),
                                    }}
                                    disabled={jobBusy || selectionRunning}
                                    onClick={() => void startSelection("artwork")}
                                    title={
                                        "Download a cover for the selected files that are missing " +
                                        "one. Tick overwrite to replace the artwork they already have."
                                    }
                                >
                                    {selectionRunning && selectionJob?.operation === "artwork"
                                        ? "Fetching..."
                                        : "Fetch artwork"}
                                </button>
                            </div>

                            <label style={{ ...styles.row, marginTop: "8px", fontSize: "12px" }}>
                                <input
                                    type="checkbox"
                                    checked={overwriteExisting}
                                    onChange={(event) =>
                                        setOverwriteExisting(event.target.checked)
                                    }
                                />
                                Replace existing artwork and fields ({checkedWithArtwork} with
                                artwork; off = fill blanks only)
                            </label>

                            <div style={{ ...styles.row, marginTop: "10px" }}>
                                <button
                                    type="button"
                                    style={styles.secondaryButton}
                                    disabled={busy}
                                    onClick={() => void markExcluded(true)}
                                    title="Hide these from search and every fetch"
                                >
                                    Mark as not JAV
                                </button>
                                <button
                                    type="button"
                                    style={styles.secondaryButton}
                                    disabled={busy}
                                    onClick={() => void markExcluded(false)}
                                >
                                    Keep in library
                                </button>
                                <button
                                    type="button"
                                    style={styles.ghostButton}
                                    onClick={() => setChecked([])}
                                >
                                    Clear selection
                                </button>
                            </div>

                            <p style={{ ...styles.statusLine, color: "#bae6fd" }}>
                                Extract codes is instant and offline. Fetching artwork and metadata
                                needs a code: stored, or read from the file name. Files with neither
                                are reported as &quot;no code&quot; instead of being guessed at.
                                {selectionEta
                                    ? ` At the current pace the fetch takes about ${selectionEta.label}.`
                                    : ""}
                            </p>
                        </div>
                    ) : null}

                    {selectionJob ? (
                        <div style={{ ...styles.infoBox, marginTop: "10px" }}>
                            <div style={styles.row}>
                                <strong>
                                    {selectionJob.operation === "artwork"
                                        ? "Artwork fetch"
                                        : "Metadata fetch"}
                                </strong>
                                <span style={styles.badge}>
                                    {selectionJob.status}
                                </span>
                                <span style={styles.itemMeta}>
                                    {selectionJob.processedItems} of {selectionJob.totalItems}{" "}
                                    processed
                                </span>
                                {selectionJob.overwriteExisting ? (
                                    <span style={styles.badgeWarn}>overwrite on</span>
                                ) : null}
                            </div>

                            <div style={styles.progressTrack}>
                                <div
                                    style={{
                                        ...styles.progressFill,
                                        width: `${
                                            selectionJob.totalItems
                                                ? Math.min(
                                                      100,
                                                      Math.round(
                                                          (selectionJob.processedItems /
                                                              selectionJob.totalItems) *
                                                              100
                                                      )
                                                  )
                                                : 0
                                        }%`,
                                    }}
                                />
                            </div>

                            <p style={styles.statusLine}>
                                saved {selectionJob.savedCount}, skipped{" "}
                                {selectionJob.skippedCount}, no code{" "}
                                {selectionJob.noCodeCount}, not found{" "}
                                {selectionJob.notFoundCount}, failed{" "}
                                {selectionJob.failedCount}
                                {selectionRunning && remainingEta
                                    ? ` - about ${remainingEta.label} left at the current pace`
                                    : ""}
                            </p>
                            {selectionJob.currentItem ? (
                                <p style={styles.pathLine}>
                                    current: {selectionJob.currentItem}
                                </p>
                            ) : null}
                            {selectionJob.error ? (
                                <p style={styles.errorLine}>{selectionJob.error}</p>
                            ) : null}

                            <div style={{ ...styles.row, marginTop: "8px" }}>
                                <button
                                    type="button"
                                    style={styles.secondaryButton}
                                    disabled={!selectionRunning || jobBusy}
                                    onClick={() => void cancelSelection()}
                                >
                                    Cancel job
                                </button>
                                <button
                                    type="button"
                                    style={styles.ghostButton}
                                    onClick={() => {
                                        setSelectionJob(null)
                                        lastSelectionStatus.current = "idle"
                                    }}
                                >
                                    Dismiss results
                                </button>
                            </div>

                            {selectionJob.results.length ? (
                                <div
                                    style={{
                                        ...styles.pre,
                                        maxHeight: "200px",
                                    }}
                                >
                                    {selectionJob.results.map((result) => (
                                        <div key={result.itemId}>
                                            [{SELECTION_STATUS_LABELS[result.status]}]{" "}
                                            {result.code ? `${result.code} - ` : ""}
                                            {result.filename} - {result.detail}
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    <div style={{ ...styles.listWrap, marginTop: "12px" }}>
                        {data?.items.length ? (
                            data.items.map((item) => (
                                <div
                                    key={item.id}
                                    style={{
                                        ...styles.itemRow,
                                        ...(item.id === selectedId
                                            ? styles.itemRowSelected
                                            : {}),
                                    }}
                                >
                                    <label style={{ display: "flex", alignItems: "start", gap: "8px" }}>
                                        <input
                                            type="checkbox"
                                            checked={checked.includes(item.id)}
                                            onChange={() => toggleChecked(item.id)}
                                            aria-label={"Select " + item.filename}
                                        />
                                        <span style={styles.thumb} />
                                    </label>

                                    <button
                                        type="button"
                                        style={{
                                            background: "transparent",
                                            border: "none",
                                            padding: 0,
                                            color: "inherit",
                                            textAlign: "left",
                                            cursor: "pointer",
                                        }}
                                        onClick={() => setSelectedId(item.id)}
                                    >
                                        <div style={styles.itemName}>
                                            {item.title ?? item.filename}
                                        </div>
                                        <div style={styles.itemMeta}>
                                            {[item.code, item.studio, item.year]
                                                .filter(Boolean)
                                                .join(" - ") || item.relativePath}
                                        </div>
                                        <div style={styles.itemMeta}>
                                            {item.actresses.slice(0, 3).join(", ") ||
                                                "no actress"}
                                        </div>
                                        <div style={styles.badgeWrap}>
                                            {item.isExcluded ? (
                                                <span style={styles.badgeWarn}>
                                                    not JAV (hidden)
                                                </span>
                                            ) : null}
                                            {item.isManuallyEdited ? (
                                                <span style={styles.badgeOk}>edited</span>
                                            ) : null}
                                            {item.missingFields.length ? (
                                                <span style={styles.badgeWarn}>
                                                    missing {item.missingFields.join(", ")}
                                                </span>
                                            ) : (
                                                <span style={styles.badgeOk}>complete</span>
                                            )}
                                            {!item.code && item.inferredCodes.length ? (
                                                <span style={styles.badgeInfo}>
                                                    code guess {item.inferredCodes[0].code}
                                                </span>
                                            ) : null}
                                        </div>
                                    </button>
                                </div>
                            ))
                        ) : (
                            <p style={styles.panelText}>
                                {loading
                                    ? "Loading items..."
                                    : "Nothing matches those filters."}
                            </p>
                        )}
                    </div>
                </div>
            </div>

            <div>
                {selected ? (
                    <EditorPanel
                        item={selected}
                        onSaved={handleSaved}
                        onSelectItem={setSelectedId}
                    />
                ) : (
                    <div style={styles.panel}>
                        <p style={styles.panelText}>
                            Pick a file on the left to edit its metadata.
                        </p>
                    </div>
                )}
            </div>
        </div>
    )
}
