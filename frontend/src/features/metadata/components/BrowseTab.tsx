"use client"

import { useCallback, useEffect, useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import {
    BrowseRequest,
    ItemListResponse,
    MISSING_FIELD_LABELS,
    MISSING_FIELD_ORDER,
    MetadataItem,
    MissingField,
} from "../types"
import { EditorPanel } from "./EditorPanel"

type Props = {
    summaryRefreshKey: number
    onItemsChanged: () => void
    /** A filter pushed in by the counts section, e.g. "missing artwork". */
    request: BrowseRequest | null
}

const SORT_OPTIONS: Array<{ value: string; label: string }> = [
    { value: "incomplete", label: "Fewest fields missing" },
    { value: "recent", label: "Recently scanned" },
    { value: "edited", label: "Recently edited" },
    { value: "title", label: "Title" },
    { value: "code", label: "Code" },
    { value: "year", label: "Year" },
]

const PAGE_SIZE = 25

/**
 * Filter the library down to what needs work, then fix it one file or one
 * selection at a time.
 *
 * Bulk actions are deliberately few and always confirmed: the two that exist are
 * "write the code I can already read off the file name" (no network, reversible)
 * and "this is not a JAV video" (excluded from everything until undone).
 */
export const BrowseTab = ({ summaryRefreshKey, onItemsChanged, request }: Props) => {
    const [query, setQuery] = useState("")
    const [debouncedQuery, setDebouncedQuery] = useState("")
    const [missing, setMissing] = useState<MissingField[]>([])
    const [missingMode, setMissingMode] = useState<"any" | "all">("any")
    const [status, setStatus] = useState<"all" | "missing" | "partial">("all")
    const [sort, setSort] = useState("incomplete")
    const [page, setPage] = useState(1)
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

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedQuery(query), 300)
        return () => clearTimeout(timer)
    }, [query])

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
                limit: PAGE_SIZE,
                offset: (page - 1) * PAGE_SIZE,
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
        includeUnavailable,
        excluded,
        possibleNonJav,
    ])

    useEffect(() => {
        void loadItems()
    }, [loadItems, summaryRefreshKey])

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

        if (checkedWithGuess === 0) {
            setMessage(
                "None of the selected files has a code in its name or title, so there is nothing to extract."
            )
            return
        }

        const confirmed = window.confirm(
            `Write the code found in the file name or title onto ${checkedWithGuess} of the ` +
                `${checked.length} selected file(s)?\n\n` +
                checkedItems
                    .filter((item) => !item.code && item.inferredCodes.length)
                    .slice(0, 8)
                    .map(
                        (item) =>
                            `${item.inferredCodes[0].code}  <-  ${item.filename.slice(0, 60)}`
                    )
                    .join("\n") +
                (checkedWithGuess > 8 ? `\n... and ${checkedWithGuess - 8} more` : "") +
                "\n\nFiles without a readable code are skipped."
        )
        if (!confirmed) {
            return
        }

        setBusy(true)
        setError("")

        try {
            const result = await metadataApi.applyCodes({
                itemIds: checked,
                minConfidence: 0.6,
            })
            setMessage(
                `Wrote ${result.updatedItems} code(s); skipped ${result.skipped.length}. ` +
                    "They are now searchable by code and ready to fetch metadata."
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

    const total = data?.total ?? 0
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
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
                    </div>

                    {checked.length ? (
                        <div style={{ ...styles.warningBox, background: "rgba(2, 132, 199, 0.16)", color: "#bae6fd" }}>
                            <div style={styles.row}>
                                <strong>{checked.length} selected</strong>
                                <span style={styles.itemMeta}>
                                    {checkedWithCode} with a code, {checkedWithGuess} with a
                                    code guess
                                </span>
                            </div>
                            <div style={{ ...styles.row, marginTop: "8px" }}>
                                <button
                                    type="button"
                                    style={styles.smallButton}
                                    disabled={busy}
                                    onClick={() => void extractCodes()}
                                    title="Read the code out of the file name or title and write it"
                                >
                                    Extract codes
                                </button>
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
