"use client"

import { VideoCard } from "./VideoCard"
import { Video } from "./types"
import { useState } from "react"
import { metadataApi } from "@/features/metadata/api"
import type { EditableField } from "@/features/metadata/types"

type Props = {
    videos: Video[]
    selectedVideoId?: string | null
    onSelect: (video: Video) => void
    onUpdate: (video: Video) => void
}

function ResultActions({ video, onUpdate }: { video: Video; onUpdate: Props["onUpdate"] }) {
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState("")
    const fetchMissing = async (imageOnly: boolean) => {
        const code = video.code?.trim().toUpperCase()
        if (!code) return
        setBusy(true)
        setMessage("Looking up " + code + "...")
        try {
            const lookup = await metadataApi.lookup({ itemId: video.id, code })
            const matches = lookup.candidates.filter(candidate => candidate.code.trim().toUpperCase() === code)
            const candidate = matches.find(item => !imageOnly || item.coverUrl)
            if (!candidate) {
                setMessage(lookup.errors[0]?.message ?? "No matching metadata found.")
                return
            }
            const latest = await metadataApi.item(video.id)
            if (latest.code?.trim().toUpperCase() !== code) {
                setMessage("The indexed code changed. Refresh and retry.")
                return
            }
            const fields: EditableField[] = imageOnly ? ["artwork"] :
                ["artwork", "title", "studio", "plot", "actresses", "tags", "year", "runtimeMinutes"]
            const result = await metadataApi.apply({
                itemId: video.id, expectedCode: code, candidate, alternativeCandidates: matches,
                overwriteExisting: false, applyFields: fields,
            })
            const { item } = result
            onUpdate({ ...video, title: item.title, studio: item.studio, plot: item.plot,
                actresses: item.actresses, tags: item.tags, year: item.year,
                runtimeMinutes: item.runtimeMinutes, thumbnailPath: item.thumbnailPath })
            setMessage(result.appliedFields.length || result.artwork?.saved
                ? "Metadata updated." : result.artwork?.skippedReason ?? "No missing fields could be filled.")
        } catch (error) {
            setMessage(error instanceof Error ? error.message : "Metadata lookup failed.")
        } finally {
            setBusy(false)
        }
    }
    return <div style={{ padding: "6px", overflowWrap: "anywhere" }}>
        {video.code && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button disabled={busy} onClick={() => void fetchMissing(false)}>Fetch metadata</button>
            {!video.thumbnailPath && <button disabled={busy} onClick={() => void fetchMissing(true)}>Fetch image</button>}
        </div>}
        <details>
            <summary>File location</summary>
            <code>{video.videoPath}</code>{" "}
            <button onClick={() => void navigator.clipboard.writeText(video.videoPath)
                .then(() => setMessage("Path copied."), () => setMessage("Could not copy the path."))}>Copy path</button>
        </details>
        <small role="status">{message}</small>
    </div>
}

export const HomeFeed = ({ videos, selectedVideoId, onSelect, onUpdate }: Props) => {
    return (
        <div style={styles.grid}>
            {videos.map((video) => (
                <div key={video.id}>
                <VideoCard
                    video={video}
                    isSelected={selectedVideoId === video.id}
                    onSelect={onSelect}
                />
                <ResultActions video={video} onUpdate={onUpdate} />
                </div>
            ))}
        </div>
    )
}

const styles = {
    grid: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))",
        gap: "16px",
        padding: "12px",
    },
}
