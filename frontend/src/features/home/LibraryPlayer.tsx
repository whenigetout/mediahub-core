import { useEffect, useRef, useState, type CSSProperties } from "react"

const defaults = { Arrow: 30, Ctrl: 60, Shift: 5 }
const storageKey = "mediahub.seek"

export function LibraryPlayer({ id, src, style, onEnded, autoPlay }: {
    id: string; src: string; style: CSSProperties; onEnded?: () => void; autoPlay?: boolean
}) {
    const video = useRef<HTMLVideoElement>(null)
    const [steps, setSteps] = useState(defaults)
    const [draft, setDraft] = useState<Partial<Record<keyof typeof defaults, string>>>({})
    const endpoint = "/api/library/watch?id=" + encodeURIComponent(id)

    useEffect(() => {
        try {
            const saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}")
            setSteps({
                Arrow: validStep(saved.Arrow, 30),
                Ctrl: validStep(saved.Ctrl, 60),
                Shift: validStep(saved.Shift, 5),
            })
        } catch {
            // Use defaults if storage is unavailable.
        }
    }, [])

    useEffect(() => {
        const player = video.current
        if (!player) return
        const controller = new AbortController()
        let position = player.currentTime
        let seconds = 0
        let playing = false
        let last = 0
        let savedPosition = position
        let queue = Promise.resolve()

        function save(completed = false) {
            if (!seconds && position === savedPosition && !completed) return
            const watched = seconds
            const nextPosition = completed ? 0 : position
            seconds = 0
            savedPosition = nextPosition
            if (completed) position = 0
            queue = queue.then(async () => {
                const response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ position: nextPosition, seconds: watched, completed }),
                    keepalive: true,
                })
                if (!response.ok) throw new Error("Watch save failed")
            }).catch(() => {
                seconds = Math.min(60, seconds + watched)
                savedPosition = -1
            })
        }

        function tick() {
            if (!player) return
            const now = performance.now()
            const elapsed = (now - last) / 1000
            const advanced = player.currentTime - position
            if (playing && !player.seeking && advanced > 0 && advanced <= elapsed * player.playbackRate + 0.5) {
                seconds = Math.min(60, seconds + Math.min(elapsed, advanced / player.playbackRate))
            }
            position = player.currentTime
            last = now
        }
        const started = () => { tick(); playing = true }
        const stopped = () => { tick(); playing = false }
        const ended = () => { stopped(); save(true) }
        const paused = () => { stopped(); if (!player.ended) save() }
        const leaving = () => { if (!player.ended) { tick(); save() } }
        const listeners = { playing: started, waiting: stopped, seeking: stopped, seeked: () => {
            tick()
            playing = !player.paused
        }, timeupdate: tick, pause: paused, ended }
        for (const [event, handler] of Object.entries(listeners)) player.addEventListener(event, handler)
        const timer = window.setInterval(leaving, 10000)
        window.addEventListener("pagehide", leaving)
        void fetch(endpoint, { signal: controller.signal }).then(async response => {
            if (!response.ok) return
            const stats = await response.json()
            const resume = () => {
                const offset = stats?.position_seconds
                if (!controller.signal.aborted && player.paused && !player.currentTime && offset > 0 && offset < player.duration) {
                    player.currentTime = offset
                }
            }
            if (player.readyState) resume()
            else player.addEventListener("loadedmetadata", resume, { once: true, signal: controller.signal })
        }).catch(() => {})
        return () => {
            leaving()
            controller.abort()
            window.clearInterval(timer)
            window.removeEventListener("pagehide", leaving)
            for (const [event, handler] of Object.entries(listeners)) player.removeEventListener(event, handler)
        }
    }, [endpoint])

    useEffect(() => {
        const seek = (event: KeyboardEvent) => {
                    const player = video.current
                    if (!player || (document.activeElement !== player && document.fullscreenElement !== player)) return
                    if (event.altKey || event.metaKey || (event.ctrlKey && event.shiftKey)) return
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                    if (!Number.isFinite(player.duration)) return
                    event.preventDefault()
                    event.stopPropagation()
                    const step = event.ctrlKey ? steps.Ctrl : event.shiftKey ? steps.Shift : steps.Arrow
                    player.currentTime = Math.max(0, Math.min(player.duration,
                        player.currentTime + (event.key === "ArrowLeft" ? -step : step)))
        }
        window.addEventListener("keydown", seek, true)
        return () => window.removeEventListener("keydown", seek, true)
    }, [steps])

    return (
        <>
            <video ref={video} controls autoPlay={autoPlay} onEnded={onEnded} preload="metadata" src={src} style={style} tabIndex={0}
                aria-label="Video player. Use left and right arrows to seek."
            />
            <details style={{ padding: "8px 12px" }}>
                <summary>Seek shortcuts</summary>
                {(["Arrow", "Ctrl", "Shift"] as const).map(key => (
                    <label key={key} style={{ display: "block", marginTop: 8 }}>
                        {key === "Arrow" ? "Left / Right" : key + " + Left / Right"} (seconds){" "}
                        <input type="number" min={1} max={600} value={draft[key] ?? steps[key]}
                            onChange={event => {
                                setDraft(current => ({ ...current, [key]: event.target.value }))
                                const value = validStep(event.target.valueAsNumber, 0)
                                if (!value) return
                                const next = { ...steps, [key]: value }
                                setSteps(next)
                                try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch {}
                            }}
                            onBlur={() => setDraft(current => ({ ...current, [key]: undefined }))}
                        />
                    </label>
                ))}
            </details>
        </>
    )
}

function validStep(value: number, fallback: number) {
    return Number.isInteger(value) && value >= 1 && value <= 600 ? value : fallback
}
