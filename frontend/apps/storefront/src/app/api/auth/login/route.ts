import type { NextRequest } from "next/server";
import { loginSchema } from "@/features/auth/schemas";
import { handleCredentialsRequest } from "@/lib/auth-handlers";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { apiClient, upstreamHeaders } from "@/lib/upstream";

export async function POST(request: NextRequest) {
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  // `portal` comes from the validated configuration (handed over by the handler), never from the request body.
  return handleCredentialsRequest(request, loginSchema, (body, portal, correlationId) =>
    apiClient().POST("/api/v1/auth/login", {
      body: { ...body, portal },
      headers: upstreamHeaders(request, correlationId),
    }),
  );
}
