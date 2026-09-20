import { buildBackendUrl, proxyJson } from "../_shared"

/**
 * Forwards a metadata editor request to the backend, keeping the query string
 * and JSON body intact. Every metadata route is a thin pass-through like this,
 * so the browser only ever talks to the Next.js origin.
 */
export const forwardMetadataRequest = async (
    request: Request,
    backendPath: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET"
) => {
    const url = new URL(request.url)
    const body = method === "GET" ? undefined : await request.text()

    return proxyJson(buildBackendUrl(backendPath, url.search), {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body || undefined,
    })
}
