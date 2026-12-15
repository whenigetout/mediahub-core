"use client"

import { useCallback, useEffect, useState } from "react"
import { BrowseTab, FetchTab, MergeTab, RateLimitPanel } from "./components"
import { metadataApi } from "./api"
import { styles } from "./styles"
import {
    BrowseRequest,
    EditorSummary,
    MISSING_FIELD_LABELS,
    MissingField,
    RateLimitOverview,
} from "./types"

type Tab = "browse" | "merge" | "fetch"

const TABS: Array<{ id: Tab; label: string }> = [
    { id: "browse", label: "Browse and edit" },
    { id: "merge", label: "Duplicates and merge" },
    { id: "fetch", label: "Fetch missing" },
]

// The fields worth a headline number, in the order they tend to be fixed.
const HIGHLIGHT_FIELDS: MissingField[] = [
    "code",
    "thumbnail",
    "actress",
    "studio",
    "year",
    "plot",
]

export const MetadataEditorPage = () => {
    const [tab, setTab] = useState<Tab>("browse")
    const [summary, setSummary] = useState<EditorSummary | null>(null)
    const [summaryKey, setSummaryKey] = useState(0)
    const [browseRequest, setBrowseRequest] = useState<BrowseRequest | null>(null)
    const [requestCounter, setRequestCounter] = useState(0)
    const [error, setError] = useState("")
    const [rateLimit, setRateLimit] = useState<RateLimitOverview | null>(null)

    const refreshSummary = useCallback(async () => {
        try {
            setSummary(await metadataApi.summary())
            setError("")
        } catch (summaryError) {
            setError(
                summaryError instanceof Error
                    ? summaryError.message
                    : "Could not reach the metadata editor API."
            )
        }
    }, [])

    useEffect(() => {
        // Deferred by a tick so the effect never sets state during render-pass.
        const timer = setTimeout(() => void refreshSummary(), 0)
        return () => clearTimeout(timer)
    }, [refreshSummary])

    const refreshRateLimit = useCallback(async () => {
        try {
            setRateLimit(await metadataApi.rateLimit())
        } catch {
            // The pace panel is informative; a failed poll is not worth an error.
        }
    }, [])

    // Cooldowns and fast mode change on their own, so the panel is kept fresh.
    // It is one cheap in-memory read, so polling is preferable to a stale panel.
    useEffect(() => {
        // Deferred by a tick, like the summary above, so the effect never sets
        // state during the render pass.
        const initial = setTimeout(() => void refreshRateLimit(), 0)
        const timer = setInterval(() => void refreshRateLimit(), 15_000)
        return () => {
            clearTimeout(initial)
            clearInterval(timer)
        }
    }, [refreshRateLimit])

    const handleItemsChanged = () => {
        setSummaryKey((current) => current + 1)
        void refreshSummary()
    }

    /** Counts double as filters: pressing one opens the list it describes. */
    const openBrowse = (request: Omit<BrowseRequest, "key">) => {
        setRequestCounter((current) => current + 1)
        setBrowseRequest({ ...request, key: requestCounter + 1 })
        setTab("browse")
    }

    return (
        <main style={styles.page}>
            <section style={styles.hero}>
                <div>
                    <div style={styles.kicker}>MediaHub</div>
                    <h1 style={styles.title}>Metadata Editor</h1>
                    <p style={styles.subtitle}>
                        Find the files that are missing metadata, fetch it from JAV sources using
                        the product code, fix what is wrong by hand, and rename one actress or tag
                        across the whole library when the same thing is spelled several ways.
                    </p>
                </div>

                <div style={styles.statGrid}>
                    <div style={styles.statCard}>
                        <span style={styles.statLabel}>Indexed</span>
                        <span style={styles.statValue}>{summary?.totalItems ?? "-"}</span>
                    </div>

                    {HIGHLIGHT_FIELDS.map((field) => (
                        <button
                            key={field}
                            type="button"
                            style={{ ...styles.statCard, cursor: "pointer", textAlign: "left" }}
                            title={`Show the files that are missing a ${MISSING_FIELD_LABELS[
                                field
                            ].toLowerCase()}`}
                            onClick={() =>
                                openBrowse({ missing: [field], missingMode: "any" })
                            }
                        >
                            <span style={styles.statLabel}>
                                Missing {MISSING_FIELD_LABELS[field]}
                            </span>
                            <span style={styles.statValue}>
                                {summary ? summary.missing[field] : "-"}
                            </span>
                            {field === "thumbnail" && summary ? (
                                <span style={styles.statHint}>
                                    {summary.javMissingArtworkItems} fixable now (code known)
                                </span>
                            ) : null}
                        </button>
                    ))}

                    <button
                        type="button"
                        style={{ ...styles.statCard, cursor: "pointer", textAlign: "left" }}
                        title="Files with no JAV code: the likely non-JAV imports"
                        onClick={() =>
                            openBrowse({
                                missing: [],
                                excluded: "hide",
                                possibleNonJav: true,
                            })
                        }
                    >
                        <span style={styles.statLabel}>Likely not JAV</span>
                        <span style={styles.statValue}>
                            {summary?.possibleNonJavItems ?? "-"}
                        </span>
                        <span style={styles.statHint}>no code found</span>
                    </button>

                    <button
                        type="button"
                        style={{ ...styles.statCard, cursor: "pointer", textAlign: "left" }}
                        title="Videos marked as not JAV: hidden from search and fetches"
                        onClick={() => openBrowse({ missing: [], excluded: "only" })}
                    >
                        <span style={styles.statLabel}>Marked not JAV</span>
                        <span style={styles.statValue}>{summary?.excludedItems ?? "-"}</span>
                        <span style={styles.statHint}>hidden everywhere</span>
                    </button>

                    <div style={styles.statCard}>
                        <span style={styles.statLabel}>Edited by hand</span>
                        <span style={styles.statValue}>
                            {summary?.manuallyEditedItems ?? "-"}
                        </span>
                    </div>

                    <button
                        type="button"
                        style={{ ...styles.statCard, cursor: "pointer", textAlign: "left" }}
                        onClick={() => void refreshSummary()}
                    >
                        <span style={styles.statLabel}>Counts</span>
                        <span style={{ ...styles.statValue, fontSize: "15px" }}>Refresh</span>
                    </button>
                </div>
            </section>

            <div style={styles.tabs}>
                {TABS.map((entry) => (
                    <button
                        key={entry.id}
                        type="button"
                        style={entry.id === tab ? styles.tabActive : styles.tab}
                        onClick={() => setTab(entry.id)}
                    >
                        {entry.label}
                    </button>
                ))}
            </div>

            {error ? (
                <div style={styles.panel}>
                    <p style={styles.errorLine}>
                        {error} Start the backend with the MediaHub launcher and reload this page.
                    </p>
                </div>
            ) : null}

            <RateLimitPanel overview={rateLimit} onChanged={refreshRateLimit} />

            {summary ? (
                <div style={styles.panel}>
                    <div style={styles.row}>
                        <span style={styles.statLabel}>Metadata sources</span>
                        {summary.providers.map((provider) => (
                            <span
                                key={provider.id}
                                style={
                                    !provider.enabled
                                        ? styles.badge
                                        : provider.coolingDownUntil
                                          ? styles.badgeWarn
                                          : styles.badgeInfo
                                }
                                title={
                                    provider.coolingDownUntil
                                        ? `${provider.baseUrl} - paused until ${new Date(
                                              provider.coolingDownUntil
                                          ).toLocaleTimeString()} (${provider.blockReason ?? "rate limited"})`
                                        : provider.baseUrl
                                }
                            >
                                {provider.label}
                                {provider.enabled ? "" : " (disabled)"}
                                {provider.coolingDownUntil ? " (paused)" : ""}
                            </span>
                        ))}
                        <span style={styles.itemMeta}>
                            {summary.mergeValueCounts.actress} actresses,{" "}
                            {summary.mergeValueCounts.tag} tags,{" "}
                            {summary.mergeValueCounts.studio} studios
                        </span>
                    </div>

                    {summary.recentChanges.length ? (
                        <details style={{ marginTop: "10px" }}>
                            <summary style={{ cursor: "pointer", color: "#7dd3fc" }}>
                                Recent edits ({summary.recentChanges.length})
                            </summary>
                            <div style={styles.pre}>
                                {summary.recentChanges.map((change) => (
                                    <div key={change.id}>
                                        {change.createdAt} - {change.action} {change.field}
                                        {change.source ? ` (${change.source})` : ""}:{" "}
                                        {change.oldValue ?? "-"} to {change.newValue ?? "-"}
                                    </div>
                                ))}
                            </div>
                        </details>
                    ) : null}
                </div>
            ) : null}

            {tab === "browse" ? (
                <BrowseTab
                    summaryRefreshKey={summaryKey}
                    onItemsChanged={handleItemsChanged}
                    request={browseRequest}
                    rateLimit={rateLimit}
                />
            ) : null}

            {tab === "merge" ? <MergeTab onItemsChanged={handleItemsChanged} /> : null}

            {tab === "fetch" ? (
                <FetchTab onItemsChanged={handleItemsChanged} rateLimit={rateLimit} />
            ) : null}
        </main>
    )
}
