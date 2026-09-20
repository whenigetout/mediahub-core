"use client"

import { useCallback, useEffect, useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import {
    DuplicateGroup,
    DuplicateResponse,
    MERGEABLE_FIELD_LABELS,
    MergeableField,
    MergeResponse,
    ValueListResponse,
} from "../types"

type Props = {
    onItemsChanged: () => void
}

const FIELDS: MergeableField[] = ["actress", "tag", "studio"]

const confidenceStyle = (confidence: DuplicateGroup["confidence"]) =>
    confidence === "high"
        ? styles.badgeOk
        : confidence === "medium"
          ? styles.badgeInfo
          : styles.badgeWarn

/**
 * One screen for "the same thing is spelled several ways".
 *
 * Suggestions never apply themselves. Each card shows why two values look like
 * the same thing, which one is used most, and lets the person choose a different
 * target before pressing Merge.
 */
export const MergeTab = ({ onItemsChanged }: Props) => {
    const [field, setField] = useState<MergeableField>("actress")
    const [duplicates, setDuplicates] = useState<DuplicateResponse | null>(null)
    const [values, setValues] = useState<ValueListResponse | null>(null)
    const [valueQuery, setValueQuery] = useState("")
    const [targetInput, setTargetInput] = useState<Record<string, string>>({})
    const [manualSources, setManualSources] = useState<string[]>([])
    const [manualTarget, setManualTarget] = useState("")
    const [includeLegacy, setIncludeLegacy] = useState(true)
    const [busy, setBusy] = useState<"idle" | "scanning" | "merging">("idle")
    const [result, setResult] = useState<MergeResponse | null>(null)
    const [error, setError] = useState("")

    const loadDuplicates = useCallback(
        async (selected: MergeableField) => {
            setBusy("scanning")
            setError("")
            setResult(null)

            try {
                setDuplicates(await metadataApi.duplicates(selected))
            } catch (scanError) {
                setError(
                    scanError instanceof Error ? scanError.message : "Could not scan values."
                )
            } finally {
                setBusy("idle")
            }
        },
        []
    )

    const loadValues = useCallback(async (selected: MergeableField, q?: string) => {
        try {
            setValues(await metadataApi.values(selected, q, 300))
        } catch {
            setValues(null)
        }
    }, [])

    useEffect(() => {
        setTargetInput({})
        setManualSources([])
        setManualTarget("")
        void loadDuplicates(field)
        void loadValues(field)
    }, [field, loadDuplicates, loadValues])

    const merge = async (
        sources: string[],
        target: string,
        label: string
    ) => {
        if (!sources.length || !target.trim()) {
            setError("A merge needs at least one source and a target.")
            return
        }

        if (!window.confirm(`Rename ${sources.length} value(s) to "${target}" across every file?`)) {
            return
        }

        setBusy("merging")
        setError("")

        try {
            const response = await metadataApi.merge({
                field,
                sources,
                target: target.trim(),
                includeLegacy,
            })
            setResult(response)
            setTargetInput({})
            setManualSources([])
            setManualTarget("")
            await loadDuplicates(field)
            await loadValues(field, valueQuery)
            onItemsChanged()
            setError("")
            void label
        } catch (mergeError) {
            setError(mergeError instanceof Error ? mergeError.message : "Merge failed.")
        } finally {
            setBusy("idle")
        }
    }

    const addSource = (value: string) =>
        setManualSources((current) =>
            current.includes(value) ? current : [...current, value]
        )

    return (
        <div>
            <div style={styles.panel}>
                <h3 style={styles.panelTitle}>Group the same value written differently</h3>
                <p style={styles.panelText}>
                    Scanning looks for spellings that describe one thing: word order swaps,
                    HTML leftovers, doubled names, and close spellings of a person&apos;s name.
                    Tags and studios only group on exact word matches, because
                    &quot;JUL Series&quot; and &quot;JUQ Series&quot; are different labels that
                    must not be merged.
                </p>

                <div style={styles.row}>
                    {FIELDS.map((entry) => (
                        <button
                            key={entry}
                            type="button"
                            style={entry === field ? styles.tabActive : styles.tab}
                            onClick={() => setField(entry)}
                        >
                            {MERGEABLE_FIELD_LABELS[entry]}
                        </button>
                    ))}
                    <button
                        type="button"
                        style={styles.secondaryButton}
                        disabled={busy !== "idle"}
                        onClick={() => void loadDuplicates(field)}
                    >
                        {busy === "scanning" ? "Scanning..." : "Rescan"}
                    </button>
                </div>

                <label style={{ ...styles.row, marginTop: "12px", fontSize: "13px" }}>
                    <input
                        type="checkbox"
                        checked={includeLegacy}
                        onChange={(event) => setIncludeLegacy(event.target.checked)}
                    />
                    Also rename the legacy code-keyed tables (keeps future scans consistent)
                </label>

                <p style={styles.statusLine}>
                    {duplicates
                        ? `${duplicates.groups.length} suggestion${
                              duplicates.groups.length === 1 ? "" : "s"
                          } from ${duplicates.scannedValues} distinct values.`
                        : "Scanning..."}
                </p>
                {error ? <p style={styles.errorLine}>{error}</p> : null}

                {result ? (
                    <div style={styles.infoBox}>
                        Renamed {result.sources.length} value(s) to &quot;{result.target}&quot; and
                        updated {result.updatedItems} file(s).
                        {result.legacy.map((entry) => (
                            <div key={entry.table}>
                                legacy {entry.table}:{" "}
                                {entry.skippedReason
                                    ? `skipped (${entry.skippedReason})`
                                    : `${entry.renamed} renamed, ${entry.repointed} repointed, ${entry.deleted} removed`}
                            </div>
                        ))}
                    </div>
                ) : null}
            </div>

            {duplicates?.groups.length ? (
                duplicates.groups.map((group) => {
                    const sourceValues = group.members
                        .map((member) => member.value)
                        .filter((value) => value !== (targetInput[group.suggestedTarget] ?? group.suggestedTarget))
                    const target = targetInput[group.suggestedTarget] ?? group.suggestedTarget

                    return (
                        <div key={`${group.suggestedTarget}-${group.score}`} style={styles.panel}>
                            <div style={styles.row}>
                                <strong style={{ fontSize: "15px" }}>
                                    {group.cleanupOnly ? "Tidy up" : "Possible duplicate"}:{" "}
                                    {group.members.map((member) => member.value).join(" / ")}
                                </strong>
                                <span style={confidenceStyle(group.confidence)}>
                                    {group.confidence} - {group.score}
                                </span>
                                <span style={styles.badge}>{group.totalItems} files</span>
                            </div>

                            <p style={styles.panelText}>{group.rationale}</p>

                            <div style={styles.badgeWrap}>
                                {group.members.map((member) => (
                                    <button
                                        key={member.value}
                                        type="button"
                                        style={
                                            member.value === target
                                                ? styles.chipActive
                                                : styles.chip
                                        }
                                        onClick={() =>
                                            setTargetInput((current) => ({
                                                ...current,
                                                [group.suggestedTarget]: member.value,
                                            }))
                                        }
                                        title="Keep this spelling"
                                    >
                                        {member.value} ({member.count})
                                    </button>
                                ))}
                            </div>

                            <div style={{ ...styles.rowTight, marginTop: "10px" }}>
                                <input
                                    style={styles.input}
                                    value={target}
                                    onChange={(event) =>
                                        setTargetInput((current) => ({
                                            ...current,
                                            [group.suggestedTarget]: event.target.value,
                                        }))
                                    }
                                />
                                <button
                                    type="button"
                                    style={styles.smallButton}
                                    disabled={busy !== "idle"}
                                    onClick={() =>
                                        void merge(sourceValues, target, group.suggestedTarget)
                                    }
                                >
                                    {group.cleanupOnly
                                        ? `Rename ${group.totalItems} file(s)`
                                        : "Merge"}
                                </button>
                            </div>
                        </div>
                    )
                })
            ) : (
                <div style={styles.panel}>
                    <p style={styles.panelText}>
                        {busy === "scanning"
                            ? "Looking for duplicates..."
                            : "No likely duplicates found for this field."}
                    </p>
                </div>
            )}

            <div style={styles.layoutWide}>
                <div style={styles.panel}>
                    <h3 style={styles.panelTitle}>Merge by hand</h3>
                    <p style={styles.panelText}>
                        Type the spellings to replace, then the spelling to keep. Click any value
                        on the right to add it as a source.
                    </p>

                    <label style={styles.fieldLabel}>
                        {MERGEABLE_FIELD_LABELS[field]} to replace
                    </label>
                    <div style={{ ...styles.badgeWrap, marginBottom: "8px" }}>
                        {manualSources.map((source) => (
                            <button
                                key={source}
                                type="button"
                                style={styles.chip}
                                onClick={() =>
                                    setManualSources((current) =>
                                        current.filter((entry) => entry !== source)
                                    )
                                }
                            >
                                {source} x
                            </button>
                        ))}
                    </div>
                    <input
                        style={styles.input}
                        placeholder="Comma separated names"
                        onKeyDown={(event) => {
                            if (event.key !== "Enter") {
                                return
                            }

                            event.preventDefault()
                            const input = event.currentTarget
                            input.value
                                .split(",")
                                .map((entry) => entry.trim())
                                .filter(Boolean)
                                .forEach(addSource)
                            input.value = ""
                        }}
                    />

                    <div style={{ marginTop: "12px" }}>
                        <label style={styles.fieldLabel}>Keep this spelling</label>
                        <input
                            style={styles.input}
                            value={manualTarget}
                            onChange={(event) => setManualTarget(event.target.value)}
                            placeholder="Unified name"
                        />
                    </div>

                    <div style={{ ...styles.row, marginTop: "12px" }}>
                        <button
                            type="button"
                            style={styles.primaryButton}
                            disabled={busy !== "idle" || !manualSources.length || !manualTarget.trim()}
                            onClick={() => void merge(manualSources, manualTarget, "manual")}
                        >
                            {busy === "merging" ? "Merging..." : "Merge everywhere"}
                        </button>
                        <button
                            type="button"
                            style={styles.secondaryButton}
                            onClick={() => {
                                setManualSources([])
                                setManualTarget("")
                            }}
                        >
                            Clear
                        </button>
                    </div>
                </div>

                <div style={styles.panel}>
                    <h3 style={styles.panelTitle}>All {MERGEABLE_FIELD_LABELS[field].toLowerCase()}</h3>
                    <div style={styles.rowTight}>
                        <input
                            style={styles.input}
                            value={valueQuery}
                            placeholder="Filter values"
                            onChange={(event) => setValueQuery(event.target.value)}
                        />
                        <button
                            type="button"
                            style={styles.secondaryButton}
                            onClick={() => void loadValues(field, valueQuery)}
                        >
                            Filter
                        </button>
                    </div>

                    <p style={styles.statusLine}>
                        {values
                            ? `${values.distinctValues} distinct value${
                                  values.distinctValues === 1 ? "" : "s"
                              }${values.truncated ? " (showing a subset)" : ""}`
                            : "Loading values..."}
                    </p>

                    <div style={{ ...styles.listWrap, maxHeight: "420px" }}>
                        {values?.values.map((entry) => (
                            <div key={entry.value} style={{ ...styles.row, gap: "6px" }}>
                                <button
                                    type="button"
                                    style={{ ...styles.chip, flex: "1 1 auto", textAlign: "left" }}
                                    onClick={() => addSource(entry.value)}
                                    title="Add as a source to replace"
                                >
                                    {entry.value}
                                </button>
                                <span style={styles.badge}>{entry.count}</span>
                                <button
                                    type="button"
                                    style={styles.smallButton}
                                    onClick={() => setManualTarget(entry.value)}
                                    title="Keep this spelling"
                                >
                                    keep
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    )
}
