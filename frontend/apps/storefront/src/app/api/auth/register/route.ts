import type { NextRequest } from "next/server";
import { registerSchema } from "@/features/auth/schemas";
import { handleCredentialsRequest } from "@/lib/auth-handlers";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { apiClient, upstreamHeaders } from "@/lib/upstream";

export async function POST(request: NextRequest) {
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  return handleCredentialsRequest(request, registerSchema, (body, correlationId) =>
    apiClient().POST("/api/v1/auth/register", { body, headers: upstreamHeaders(request, correlationId) }),
  );
}
