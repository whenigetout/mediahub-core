import { buildBackendUrl, proxyJson } from "../_shared"

function endpoint(request: Request) {
    const id = new URL(request.url).searchParams.get("id") ?? ""
    return buildBackendUrl(`/api/library/items/${encodeURIComponent(id)}/watch`)
}

export async function GET(request: Request) {
    return proxyJson(endpoint(request))
}

export async function POST(request: Request) {
    return proxyJson(endpoint(request), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await request.text(),
    })
}
