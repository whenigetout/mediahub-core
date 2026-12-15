import { forwardMetadataRequest } from "../../_forward"

export async function POST(request: Request) {
    return forwardMetadataRequest(request, "/api/metadata/ratelimit/boost", "POST")
}
