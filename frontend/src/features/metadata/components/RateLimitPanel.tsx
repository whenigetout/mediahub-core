"use client"

import { useState } from "react"
import { metadataApi } from "../api"
import { styles } from "../styles"
import { RateLimitOverview, formatWait } from "../types"

type Props = {
    overview: RateLimitOverview | null
    onChanged: () => void
}

const FACTOR_OPTIONS = [
    { value: 2, label: "2x faster (cautious)" },
    { value: 4, label: "4x faster" },
    { value: 8, label: "8x faster (risky)" },
]

const MINUTE_OPTIONS = [5, 10, 15]

const FAST_MODE_WARNING =
    "Fast mode shortens the gap between requests to every metadata site. Sites that already " +
    "blocked an IP are far more likely to block again, and that block normally applies to your " +
    "whole address. Use it for a handful of files, not a whole library. It switches itself off " +
    "automatically, and a site that answers 429/403 still gets its full cooldown."

const formatClock = (value: number) =>
    new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

const perCodeRange = (overview: RateLimitOverview) =>
    `${(overview.perCodeMsBest / 1000).toFixed(0)}s to ${(
        overview.perCodeMsWorst / 1000
    ).toFixed(0)}s`

const batchRange = (overview: RateLimitOverview, items: number) =>
    `${formatWait(overview.perCodeMsBest * items)} to ${formatWait(
        overview.perCodeMsWorst * items
    )}`

/**
 * Shows how the backend paces its requests, and lets the pace be raised briefly.
 *
 * The sites this app reads from ban an IP for a burst of requests, so the safe
 * pace is the default and the fast one is an explicit, expiring choice. Nothing
 * here is a suggestion - it is the live state of the request limiter.
 */
export const RateLimitPanel = ({ overview, onChanged }: Props) => {
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [factor, setFactor] = useState(4)
    const [minutes, setMinutes] = useState(10)

    const boostActive = Boolean(overview?.boost.active)
    const providers = overview?.providers ?? []
    const cooling = providers.filter((provider) => provider.coolingDownUntil)
    const gaps = providers
        .filter((provider) => provider.enabled)
        .map((provider) => provider.effectiveIntervalMs)
        .filter((value): value is number => typeof value === "number")
    const gapRange = gaps.length
        ? Math.min(...gaps) === Math.max(...gaps)
            ? formatWait(Math.min(...gaps))
            : `${formatWait(Math.min(...gaps))} to ${formatWait(Math.max(...gaps))}`
        : // A backend that predates the rate limiter answers without these fields.
          "an unknown gap"

    const describeProvider = (provider: (typeof providers)[number]) => {
        if (!provider.enabled) {
            return "disabled by METADATA_PROVIDERS"
        }

        if (provider.coolingDownUntil) {
            return `paused until ${formatClock(provider.coolingDownUntil)} (${
                provider.blockReason ?? "rate limited"
            }) - not being asked`
        }

        if (typeof provider.effectiveIntervalMs !== "number") {
            return "ready - restart the backend to see its pace"
        }

        const calls = provider.callsPerLookup ?? 1
        return `ready - ${calls} request${calls === 1 ? "" : "s"} per code, ${formatWait(
            provider.effectiveIntervalMs
        )} between requests, ${provider.requestCount ?? 0} sent`
    }

    const setFastMode = async (enabled: boolean) => {
        if (enabled && !window.confirm(`Turn on fast mode?\n\n${FAST_MODE_WARNING}\n\nContinue?`)) {
            return
        }

        setBusy(true)
        setError("")

        try {
            await metadataApi.setFastMode({ enabled, minutes, factor })
            onChanged()
        } catch (fastModeError) {
            setError(
                fastModeError instanceof Error
                    ? fastModeError.message
                    : "Could not change the fetch pace."
            )
        } finally {
            setBusy(false)
        }
    }

    const batchNote = overview?.sequentialBatch
        ? "Batch runs stop at the first source that already has what they need."
        : "Batch runs ask every configured source for every file."

    return (
        <div style={styles.panel}>
            <div style={styles.row}>
                <h3 style={{ ...styles.panelTitle, margin: 0 }}>Fetching pace and site health</h3>
                {boostActive ? (
                    <span style={styles.badgeWarn}>
                        fast mode {overview?.boost.factor}x - ends in{" "}
                        {formatWait(overview?.boost.remainingMs ?? 0)}
                    </span>
                ) : (
                    <span style={styles.badgeOk}>safe pace</span>
                )}
                {cooling.length ? (
                    <span style={styles.badgeWarn}>
                        {cooling.length} source{cooling.length === 1 ? "" : "s"} cooling down
                    </span>
                ) : null}
            </div>

            {overview ? (
                <p style={styles.panelText}>
                    Requests to one site are never sent together, and are spaced {gapRange} apart.
                    One code takes about {perCodeRange(overview)}; 25 files about{" "}
                    {batchRange(overview, 25)}. {batchNote}
                </p>
            ) : (
                <p style={styles.panelText}>Loading the current pace...</p>
            )}

            <div style={{ ...styles.row, marginTop: "8px" }}>
                <button
                    type="button"
                    style={boostActive ? styles.secondaryButton : styles.ghostButton}
                    disabled={busy}
                    title={FAST_MODE_WARNING}
                    onClick={() => void setFastMode(!boostActive)}
                >
                    {busy
                        ? "Working..."
                        : boostActive
                          ? "Turn fast mode off"
                          : "Fetch faster for a while"}
                </button>

                {boostActive ? null : (
                    <>
                        <select
                            style={{ ...styles.select, width: "auto" }}
                            value={factor}
                            onChange={(event) =>
                                setFactor(Number.parseInt(event.target.value, 10))
                            }
                            title="How much shorter the gap between requests becomes"
                        >
                            {FACTOR_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>
                                    {option.label}
                                </option>
                            ))}
                        </select>
                        <select
                            style={{ ...styles.select, width: "auto" }}
                            value={minutes}
                            onChange={(event) =>
                                setMinutes(Number.parseInt(event.target.value, 10))
                            }
                            title="Fast mode switches itself off after this long"
                        >
                            {MINUTE_OPTIONS.map((option) => (
                                <option key={option} value={option}>
                                    for {option} minutes
                                </option>
                            ))}
                        </select>
                    </>
                )}
            </div>

            <p style={styles.statusLine}>
                A site that answers 429 or 403 is paused (15 minutes, doubling each time it happens
                again) and the other sources are used instead. Nothing retries in a loop, and fast
                mode never cancels that pause.
            </p>

            {error ? <p style={styles.errorLine}>{error}</p> : null}

            <details style={{ marginTop: "10px" }}>
                <summary style={{ cursor: "pointer", color: "#7dd3fc" }}>
                    Per-source details ({providers.length} sources)
                </summary>
                <div style={{ ...styles.keyValue, marginTop: "10px" }}>
                    {providers.map((provider) => (
                        <div key={provider.id} style={{ display: "contents" }}>
                            <span style={styles.key}>{provider.label}</span>
                            <span style={styles.value}>{describeProvider(provider)}</span>
                        </div>
                    ))}
                </div>
            </details>
        </div>
    )
}
