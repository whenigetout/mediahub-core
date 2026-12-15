import { forwardMetadataRequest } from "../../_forward"

export async function GET(request: Request) {
    return forwardMetadataRequest(request, "/api/metadata/bulk/current")
}
