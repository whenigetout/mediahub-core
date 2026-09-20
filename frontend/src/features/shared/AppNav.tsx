"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"

const LINKS = [
    { href: "/", label: "Library" },
    { href: "/metadata", label: "Metadata Editor" },
]

/**
 * Top-level navigation shared by every page. It lives in the root layout so a new
 * screen only has to be added to this list to appear in the app.
 */
export const AppNav = () => {
    const pathname = usePathname()

    return (
        <nav
            style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                padding: "12px 32px",
                borderBottom: "1px solid rgba(148, 163, 184, 0.16)",
                background: "rgba(2, 6, 23, 0.85)",
                position: "sticky",
                top: 0,
                zIndex: 40,
                backdropFilter: "blur(8px)",
            }}
        >
            <span
                style={{
                    fontSize: "12px",
                    textTransform: "uppercase",
                    letterSpacing: "0.22em",
                    color: "#7dd3fc",
                    marginRight: "10px",
                }}
            >
                MediaHub
            </span>

            {LINKS.map((link) => {
                const active =
                    link.href === "/" ? pathname === "/" : pathname.startsWith(link.href)

                return (
                    <Link
                        key={link.href}
                        href={link.href}
                        style={{
                            textDecoration: "none",
                            padding: "7px 14px",
                            borderRadius: "999px",
                            fontSize: "14px",
                            fontWeight: active ? 700 : 500,
                            color: active ? "#e0f2fe" : "#cbd5e1",
                            border: active
                                ? "1px solid rgba(56, 189, 248, 0.7)"
                                : "1px solid rgba(148, 163, 184, 0.24)",
                            background: active
                                ? "rgba(2, 132, 199, 0.25)"
                                : "rgba(15, 23, 42, 0.7)",
                        }}
                    >
                        {link.label}
                    </Link>
                )
            })}
        </nav>
    )
}
