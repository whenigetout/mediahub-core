"use client"

import { useEffect, useMemo, useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import {
    EDITABLE_FIELD_LABELS,
    EDITABLE_FIELD_ORDER,
    EditableField,
    LookupCandidate,
    LookupResponse,
    MetadataDraft,
    MetadataItem,
    candidateToDraft,
    isDraftEmpty,
    itemToDraft,
} from "../types"
import { ChipEditor } from "./ChipEditor"

type Props = {
    item: MetadataItem
    onSaved: (item: MetadataItem) => void
    onSelectItem?: (id: string) => void
}

const backendOrigin =
    process.env.NEXT_PUBLIC_BACKEND_ORIGIN?.replace(/\/$/, "") ?? "http://localhost:4000"

const confidenceLabel = (confidence: number) =>
    `${Math.round(confidence * 100)}%`

/**
 * Edits one library item and fetches metadata for it.
 *
 * Fetching is deliberately two-step: a lookup never writes anything, and the
 * values only reach the database after the person picks a provider and confirms
 * which fields to write. Providers disagree about language and completeness, so
 * showing the candidates is the honest interface.
 */
export const EditorPanel = ({ item, onSaved, onSelectItem }: Props) => {
    const [draft, setDraft] = useState<MetadataDraft>(() => itemToDraft(item))
    const [codeInput, setCodeInput] = useState(item.code ?? "")
    const [lookup, setLookup] = useState<LookupResponse | null>(null)
    const [selectedProvider, setSelectedProvider] = useState<string | null>(null)
    const [applyFields, setApplyFields] = useState<EditableField[]>([])
    const [overwriteExisting, setOverwriteExisting] = useState(false)
    const [status, setStatus] = useState("")
    const [error, setError] = useState("")
    const [busy, setBusy] = useState<
        "idle" | "saving" | "looking" | "applying" | "excluding"
    >("idle")

    const missingOnItem = useMemo(
        () => EDITABLE_FIELD_ORDER.filter((field) => isDraftEmpty(itemToDraft(item), field)),
        [item]
    )

    // Reset the form whenever a different item is selected.
    useEffect(() => {
        setDraft(itemToDraft(item))
        setCodeInput(item.code ?? item.inferredCodes[0]?.code ?? "")
        setLookup(null)
        setSelectedProvider(null)
        setApplyFields(EDITABLE_FIELD_ORDER.filter((field) => isDraftEmpty(itemToDraft(item), field)))
        setStatus("")
        setError("")
        setBusy("idle")
    }, [item])

    const set = <K extends keyof MetadataDraft>(key: K, value: MetadataDraft[K]) =>
        setDraft((current) => ({ ...current, [key]: value }))

    const save = async () => {
        setBusy("saving")
        setError("")
        setStatus("")

        try {
            const updated = await metadataApi.updateItem(item.id, draft)
            setDraft(itemToDraft(updated))
            onSaved(updated)
            setStatus("Saved to the library index. A later scan will not overwrite these fields.")
        } catch (saveError) {
            setError(saveError instanceof Error ? saveError.message : "Save failed.")
        } finally {
            setBusy("idle")
        }
    }

    const runLookup = async (refresh: boolean) => {
        setBusy("looking")
        setError("")
        setLookup(null)

        try {
            const result = await metadataApi.lookup({
                itemId: item.id,
                code: codeInput.trim() || undefined,
                refresh,
            })
            setLookup(result)
            setSelectedProvider(result.candidates[0]?.provider ?? null)
            setApplyFields(EDITABLE_FIELD_ORDER.filter((field) => isDraftEmpty(itemToDraft(item), field)))

            if (!result.candidates.length) {
                setStatus(
                    result.code
                        ? `No provider returned metadata for ${result.code}.`
                        : "No code could be inferred. Type a code and search again."
                )
            } else {
                setStatus(
                    `${result.candidates.length} source${result.candidates.length === 1 ? "" : "s"} answered for ${result.code}.`
                )
            }
        } catch (lookupError) {
            setError(lookupError instanceof Error ? lookupError.message : "Lookup failed.")
        } finally {
            setBusy("idle")
        }
    }

    const candidate: LookupCandidate | undefined =
        lookup?.candidates.find((entry) => entry.provider === selectedProvider) ??
        lookup?.candidates[0]

    const applyCandidate = async () => {
        if (!candidate) {
            return
        }

        setBusy("applying")
        setError("")

        try {
            const result = await metadataApi.apply({
                itemId: item.id,
                candidate,
                // The other answers travel along so artwork can come from a
                // source that has a cover even when this one does not.
                alternativeCandidates: lookup?.candidates ?? [],
                overwriteExisting,
                applyFields: overwriteExisting ? applyFields : undefined,
            })

            setDraft(itemToDraft(result.item))
            onSaved(result.item)
            const written = result.appliedFields.filter((field) => field !== "artwork")
            const parts: string[] = []
            if (written.length) {
                parts.push(`applied ${written.join(", ")}`)
            }
            if (result.artwork?.saved) {
                parts.push(
                    `saved artwork (${Math.round((result.artwork.bytes ?? 0) / 1024)} KB)`
                )
            } else if (result.artwork?.skippedReason) {
                parts.push(`artwork: ${result.artwork.skippedReason}`)
            }

            setStatus(
                parts.length
                    ? `${parts.join("; ")} from ${candidate.providerLabel}.`
                    : "Nothing was written: the fields are already filled, or the provider had no values for them."
            )
            setLookup(null)
        } catch (applyError) {
            setError(applyError instanceof Error ? applyError.message : "Apply failed.")
        } finally {
            setBusy("idle")
        }
    }

    const useInForm = () => {
        if (!candidate) {
            return
        }

        setDraft(candidateToDraft(candidate))
        setStatus(
            `Copied ${candidate.providerLabel} values into the form. Review them, then press Save.`
        )
    }

    const dirty = JSON.stringify(draft) !== JSON.stringify(itemToDraft(item))

    const applyArtworkOnly = async () => {
        if (!candidate) {
            return
        }

        setBusy("applying")
        setError("")

        try {
            const result = await metadataApi.apply({
                itemId: item.id,
                candidate,
                alternativeCandidates: lookup?.candidates ?? [],
                applyFields: ["artwork"],
                overwriteExisting,
            })
            onSaved(result.item)
            setStatus(
                result.artwork?.saved
                    ? `Artwork saved to ${result.artwork.path}.`
                    : `Artwork was not saved: ${result.artwork?.skippedReason ?? "no cover image was returned."}`
            )
        } catch (applyError) {
            setError(applyError instanceof Error ? applyError.message : "Apply failed.")
        } finally {
            setBusy("idle")
        }
    }

    const toggleExcluded = async () => {
        const next = !item.isExcluded
        if (
            next &&
            !window.confirm(
                "Mark this file as not a JAV video? It will disappear from search, suggestions, " +
                    "duplicate merging and every fetch until you unmark it."
            )
        ) {
            return
        }

        setBusy("excluding")
        setError("")

        try {
            await metadataApi.exclude({ itemIds: [item.id], excluded: next })
            const refreshed = await metadataApi.item(item.id)
            onSaved(refreshed)
            setStatus(
                next
                    ? "Marked as not JAV. It is hidden from search and from fetches."
                    : "Returned to the library. It will appear in search and fetches again."
            )
        } catch (excludeError) {
            setError(
                excludeError instanceof Error ? excludeError.message : "The update failed."
            )
        } finally {
            setBusy("idle")
        }
    }

    return (
        <div style={styles.panel}>
            <div style={styles.row}>
                <img
                    src={`${backendOrigin}/api/library/items/${item.id}/thumbnail`}
                    alt=""
                    style={{ ...styles.thumb, width: "96px", height: "72px" }}
                    onError={(event) => {
                        ;(event.target as HTMLImageElement).style.visibility = "hidden"
                    }}
                />
                <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                    <div style={styles.itemName}>{item.filename}</div>
                    <div style={styles.pathLine}>{item.relativePath}</div>
                    <div style={styles.badgeWrap}>
                        {item.isManuallyEdited ? (
                            <span style={styles.badgeOk}>edited by hand</span>
                        ) : null}
                        {item.metadataSource ? (
                            <span style={styles.badge}>source: {item.metadataSource}</span>
                        ) : null}
                        {item.missingFields.length ? (
                            <span style={styles.badgeWarn}>
                                missing {item.missingFields.join(", ")}
                            </span>
                        ) : (
                            <span style={styles.badgeOk}>complete</span>
                        )}
                    </div>
                </div>
            </div>

            <div style={{ ...styles.row, marginTop: "12px" }}>
                <a
                    style={{ ...styles.ghostButton, textDecoration: "none" }}
                    href={`${backendOrigin}/api/library/items/${item.id}/stream`}
                    target="_blank"
                    rel="noreferrer"
                >
                    Open video
                </a>
                {onSelectItem ? (
                    <button
                        type="button"
                        style={styles.ghostButton}
                        onClick={() => onSelectItem(item.id)}
                    >
                        Reload
                    </button>
                ) : null}
                <span style={styles.pathLine}>{item.nfoPath ?? "no .nfo sidecar"}</span>
            </div>

            <div style={{ ...styles.row, marginTop: "10px" }}>
                <button
                    type="button"
                    style={item.isExcluded ? styles.secondaryButton : styles.dangerButton}
                    disabled={busy !== "idle"}
                    onClick={() => void toggleExcluded()}
                >
                    {busy === "excluding"
                        ? "Updating..."
                        : item.isExcluded
                          ? "Return to the library"
                          : "This is not a JAV video"}
                </button>
                {item.isExcluded ? (
                    <span style={styles.statHint}>
                        hidden from search, suggestions, merges, and fetches
                    </span>
                ) : (
                    <span style={styles.statHint}>
                        marking it keeps the row and its metadata, but hides it everywhere
                    </span>
                )}
            </div>

            <div style={{ ...styles.card, marginTop: "12px" }}>
                <div style={styles.row}>
                    <span style={styles.fieldLabel}>Artwork</span>
                    {item.thumbnailPath ? (
                        <span style={styles.badgeOk}>present</span>
                    ) : (
                        <span style={styles.badgeWarn}>missing</span>
                    )}
                </div>
                <div style={{ ...styles.row, marginTop: "8px", alignItems: "flex-start" }}>
                    {item.thumbnailPath ? (
                        <img
                            src={`${backendOrigin}/api/library/items/${item.id}/thumbnail?v=${encodeURIComponent(
                                item.thumbnailPath
                            )}`}
                            alt=""
                            style={{ ...styles.thumb, width: "120px", height: "90px" }}
                            onError={(event) => {
                                ;(event.target as HTMLImageElement).style.visibility = "hidden"
                            }}
                        />
                    ) : (
                        <div
                            style={{
                                ...styles.thumb,
                                width: "120px",
                                height: "90px",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                color: "#94a3b8",
                                fontSize: "12px",
                            }}
                        >
                            no artwork
                        </div>
                    )}
                    <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                        <div style={styles.pathLine}>
                            {item.thumbnailPath ?? "No image file sits next to this video."}
                        </div>
                        <div style={{ ...styles.row, marginTop: "8px" }}>
                            <button
                                type="button"
                                style={{
                                    ...styles.smallButton,
                                    ...(busy !== "idle" || !candidate
                                        ? styles.disabledButton
                                        : {}),
                                }}
                                disabled={busy !== "idle" || !candidate}
                                title={
                                    candidate
                                        ? `Download the cover from ${candidate.providerLabel}`
                                        : "Search a code first"
                                }
                                onClick={() => void applyArtworkOnly()}
                            >
                                {busy === "applying" ? "Working..." : "Fetch artwork"}
                            </button>
                            {item.thumbnailPath ? (
                                <label style={{ ...styles.row, fontSize: "12px" }}>
                                    <input
                                        type="checkbox"
                                        checked={overwriteExisting}
                                        onChange={(event) =>
                                            setOverwriteExisting(event.target.checked)
                                        }
                                    />
                                    allow replacing it
                                </label>
                            ) : null}
                        </div>
                        <p style={styles.statusLine}>
                            Artwork comes from whichever source has a cover, and is saved next to
                            the video as &quot;&lt;file name&gt;.jpg&quot;, where a rescan finds it.
                        </p>
                    </div>
                </div>
            </div>

            <div style={{ marginTop: "14px" }}>
                <label style={styles.fieldLabel}>Title</label>
                <input
                    style={styles.input}
                    value={draft.title}
                    onChange={(event) => set("title", event.target.value)}
                    placeholder="Title"
                />
            </div>

            <div style={{ ...styles.fieldGrid, marginTop: "10px" }}>
                <div>
                    <label style={styles.fieldLabel}>Code</label>
                    <input
                        style={styles.input}
                        value={draft.code}
                        onChange={(event) => set("code", event.target.value)}
                        placeholder="ABC-123"
                    />
                </div>
                <div>
                    <label style={styles.fieldLabel}>Studio</label>
                    <input
                        style={styles.input}
                        value={draft.studio}
                        onChange={(event) => set("studio", event.target.value)}
                        placeholder="Studio"
                    />
                </div>
                <div>
                    <label style={styles.fieldLabel}>Year</label>
                    <input
                        style={styles.input}
                        value={draft.year}
                        onChange={(event) => set("year", event.target.value)}
                        placeholder="2024"
                        inputMode="numeric"
                    />
                </div>
                <div>
                    <label style={styles.fieldLabel}>Runtime (minutes)</label>
                    <input
                        style={styles.input}
                        value={draft.runtimeMinutes}
                        onChange={(event) => set("runtimeMinutes", event.target.value)}
                        placeholder="120"
                        inputMode="numeric"
                    />
                </div>
            </div>

            <ChipEditor
                label="Actresses"
                values={draft.actresses}
                onChange={(values) => set("actresses", values)}
                placeholder="Add an actress and press Enter"
                hint="Use Duplicates & Merge to rename one actress across every file at once."
            />

            <ChipEditor
                label="Tags"
                values={draft.tags}
                onChange={(values) => set("tags", values)}
                placeholder="Add a tag and press Enter"
            />

            <div>
                <label style={styles.fieldLabel}>Plot</label>
                <textarea
                    style={styles.textarea}
                    value={draft.plot}
                    onChange={(event) => set("plot", event.target.value)}
                    placeholder="Plot summary"
                />
            </div>

            <div style={{ ...styles.row, marginTop: "12px" }}>
                <button
                    type="button"
                    style={{ ...styles.primaryButton, ...(busy !== "idle" ? styles.disabledButton : {}) }}
                    disabled={busy !== "idle"}
                    onClick={() => void save()}
                >
                    {busy === "saving" ? "Saving..." : dirty ? "Save changes" : "Save"}
                </button>
                <button
                    type="button"
                    style={styles.secondaryButton}
                    disabled={busy !== "idle" || !dirty}
                    onClick={() => {
                        setDraft(itemToDraft(item))
                        setStatus("Reverted to the stored values.")
                    }}
                >
                    Revert
                </button>
            </div>

            <div style={{ marginTop: "18px", borderTop: "1px solid rgba(148,163,184,0.16)", paddingTop: "14px" }}>
                <h3 style={styles.panelTitle}>Fetch from the web</h3>

                {item.inferredCodes.length ? (
                    <div style={{ marginBottom: "10px" }}>
                        <div style={styles.fieldLabel}>
                            Code found in the title or file name
                        </div>
                        <div style={styles.badgeWrap}>
                            {item.inferredCodes.slice(0, 6).map((guess) => (
                                <button
                                    key={guess.code}
                                    type="button"
                                    style={draft.code === guess.code ? styles.chipActive : styles.chip}
                                    title={guess.reason}
                                    onClick={() => {
                                        set("code", guess.code)
                                        setCodeInput(guess.code)
                                    }}
                                >
                                    {guess.knownLocally ? "* " : ""}
                                    {guess.code} - {confidenceLabel(guess.confidence)}
                                </button>
                            ))}
                        </div>
                        <p style={styles.statusLine}>
                            Press one to use it as the code. A * marks a code your database
                            already knows.
                        </p>
                    </div>
                ) : null}

                <div style={styles.rowTight}>
                    <input
                        style={styles.input}
                        value={codeInput}
                        onChange={(event) => setCodeInput(event.target.value)}
                        placeholder="Code to look up, e.g. ADN-110"
                    />
                    <button
                        type="button"
                        style={{ ...styles.smallButton, ...(busy !== "idle" ? styles.disabledButton : {}) }}
                        disabled={busy !== "idle"}
                        onClick={() => void runLookup(false)}
                    >
                        {busy === "looking" ? "Searching..." : "Search"}
                    </button>
                    <button
                        type="button"
                        style={styles.secondaryButton}
                        disabled={busy !== "idle"}
                        onClick={() => void runLookup(true)}
                        title="Ignore the 30 day cache and ask the sites again"
                    >
                        Refresh
                    </button>
                </div>

                {status ? <p style={styles.statusLine}>{status}</p> : null}
                {error ? <p style={styles.errorLine}>{error}</p> : null}

                {lookup?.errors.length ? (
                    <div style={styles.warningBox}>
                        {lookup.errors.map((entry) => (
                            <span key={`${entry.provider}-${entry.message}`}>
                                <strong>{entry.providerLabel}</strong>: {entry.message}
                                {entry.kind === "rate-limited" ? " (paused)" : ""}
                            </span>
                        ))}
                    </div>
                ) : null}

                {lookup?.candidates.length ? (
                    <div style={{ marginTop: "12px" }}>
                        <div style={styles.row}>
                            <label style={styles.fieldLabel}>Source</label>
                            <select
                                style={{ ...styles.select, maxWidth: "260px" }}
                                value={candidate?.provider ?? ""}
                                onChange={(event) => setSelectedProvider(event.target.value)}
                            >
                                {lookup.candidates.map((entry) => (
                                    <option key={entry.provider} value={entry.provider}>
                                        {entry.providerLabel} ({entry.fieldsFound.length} fields
                                        {entry.language ? `, ${entry.language}` : ""})
                                    </option>
                                ))}
                            </select>
                        </div>

                        {candidate ? (
                            <div style={styles.card}>
                                <div style={styles.row}>
                                    <strong style={{ fontSize: "14px" }}>
                                        {candidate.title ?? "(no title)"}
                                    </strong>
                                    {candidate.cached ? (
                                        <span style={styles.badge}>cached</span>
                                    ) : null}
                                    {candidate.coverUrl ? (
                                        <span style={styles.badgeInfo}>cover available</span>
                                    ) : (
                                        <span style={styles.badge}>no cover image</span>
                                    )}
                                </div>
                                <div style={{ ...styles.keyValue, marginTop: "8px" }}>
                                    <span style={styles.key}>Code</span>
                                    <span style={styles.value}>{candidate.code}</span>
                                    <span style={styles.key}>Studio</span>
                                    <span style={styles.value}>{candidate.studio ?? "-"}</span>
                                    <span style={styles.key}>Released</span>
                                    <span style={styles.value}>
                                        {candidate.year ?? "-"}
                                        {candidate.runtimeMinutes
                                            ? ` - ${candidate.runtimeMinutes} min`
                                            : ""}
                                    </span>
                                    <span style={styles.key}>Actresses</span>
                                    <span style={styles.value}>
                                        {candidate.actresses.join(", ") || "-"}
                                    </span>
                                    <span style={styles.key}>Tags</span>
                                    <span style={styles.value}>
                                        {candidate.tags.slice(0, 12).join(", ") || "-"}
                                    </span>
                                    <span style={styles.key}>Fields</span>
                                    <span style={styles.value}>
                                        {candidate.fieldsFound.join(", ") || "-"}
                                    </span>
                                </div>
                                {candidate.sourceUrl ? (
                                    <a
                                        href={candidate.sourceUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        style={{ ...styles.pathLine, color: "#7dd3fc" }}
                                    >
                                        {candidate.sourceUrl}
                                    </a>
                                ) : null}
                            </div>
                        ) : null}

                        <div style={{ marginTop: "10px" }}>
                            <label style={styles.fieldLabel}>Fields to write</label>
                            <div style={styles.badgeWrap}>
                                {EDITABLE_FIELD_ORDER.map((field) => {
                                    const active = applyFields.includes(field)
                                    const alreadyFilled = !missingOnItem.includes(field)

                                    return (
                                        <button
                                            key={field}
                                            type="button"
                                            style={active ? styles.chipActive : styles.chip}
                                            title={
                                                alreadyFilled
                                                    ? "This item already has a value"
                                                    : "Currently empty on this item"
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
                                            {alreadyFilled ? " *" : ""}
                                        </button>
                                    )
                                })}
                            </div>
                            <p style={styles.statusLine}>
                                * already filled on this item. Filled fields are only overwritten
                                when &quot;Overwrite&quot; is on.
                            </p>
                        </div>

                        <label style={{ ...styles.row, marginTop: "10px", fontSize: "13px" }}>
                            <input
                                type="checkbox"
                                checked={overwriteExisting}
                                onChange={(event) => setOverwriteExisting(event.target.checked)}
                            />
                            Overwrite the values this item already has
                        </label>

                        <div style={{ ...styles.row, marginTop: "12px" }}>
                            <button
                                type="button"
                                style={styles.smallButton}
                                disabled={busy !== "idle"}
                                onClick={applyCandidate}
                            >
                                {busy === "applying" ? "Applying..." : "Apply and save"}
                            </button>
                            <button
                                type="button"
                                style={styles.secondaryButton}
                                disabled={busy !== "idle"}
                                onClick={useInForm}
                            >
                                Copy into the form
                            </button>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    )
}
