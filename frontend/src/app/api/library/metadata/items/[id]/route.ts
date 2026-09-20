import { forwardMetadataRequest } from "../../_forward"

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params
    return forwardMetadataRequest(request, `/api/metadata/items/${encodeURIComponent(id)}`)
}

export async function PATCH(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params
    return forwardMetadataRequest(
        request,
        `/api/metadata/items/${encodeURIComponent(id)}`,
        "PATCH"
    )
}
