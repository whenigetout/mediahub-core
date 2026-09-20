"use client"

import { useState } from "react"
import { styles } from "../styles"

type Props = {
    label: string
    values: string[]
    onChange: (values: string[]) => void
    placeholder?: string
    /** Shown under the input, e.g. "removing a name here does not rename files". */
    hint?: string
}

const unique = (values: string[]) => {
    const seen = new Set<string>()
    const result: string[] = []

    for (const value of values) {
        const trimmed = value.trim()
        if (!trimmed) {
            continue
        }

        const key = trimmed.toLowerCase()
        if (seen.has(key)) {
            continue
        }

        seen.add(key)
        result.push(trimmed)
    }

    return result
}

/**
 * Edits a list of names or tags as chips. Enter or comma commits the typed
 * value, and pasting a comma-separated list adds every entry at once, which is
 * how most people will move metadata around.
 */
export const ChipEditor = ({ label, values, onChange, placeholder, hint }: Props) => {
    const [draft, setDraft] = useState("")

    const commit = (raw: string) => {
        const parts = raw
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)

        if (!parts.length) {
            return
        }

        onChange(unique([...values, ...parts]))
        setDraft("")
    }

    const remove = (value: string) =>
        onChange(values.filter((entry) => entry !== value))

    const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Enter" || event.key === ",") {
            event.preventDefault()
            commit(draft)
            return
        }

        if (event.key === "Backspace" && !draft && values.length) {
            remove(values[values.length - 1])
        }
    }

    return (
        <div style={{ marginBottom: "12px" }}>
            <label style={styles.fieldLabel}>{label}</label>
            {values.length ? (
                <div style={{ ...styles.badgeWrap, marginBottom: "8px" }}>
                    {values.map((value) => (
                        <button
                            key={value}
                            type="button"
                            style={styles.chip}
                            title="Remove"
                            onClick={() => remove(value)}
                        >
                            {value} x
                        </button>
                    ))}
                </div>
            ) : null}
            <div style={styles.rowTight}>
                <input
                    style={styles.input}
                    value={draft}
                    placeholder={placeholder ?? "Type a name and press Enter"}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleKeyDown}
                    onBlur={() => commit(draft)}
                />
                <button type="button" style={styles.smallButton} onClick={() => commit(draft)}>
                    Add
                </button>
            </div>
            {hint ? <p style={{ ...styles.statusLine, marginTop: "6px" }}>{hint}</p> : null}
        </div>
    )
}
