import type { NextRequest } from "next/server";
import { registerSchema } from "@/features/auth/schemas";
import { handleCredentialsRequest } from "@/lib/auth-handlers";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { apiClient, upstreamHeaders } from "@/lib/upstream";

export async function POST(request: NextRequest) {
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  return handleCredentialsRequest(request, registerSchema, (body, portal, correlationId) => {
    // Public registration exists for the customer and seller portals only (the route policy already answers 404 elsewhere;
    // this narrows the type, and the API refuses "admin" for registration as well).
    if (portal === "admin") return Promise.reject(new Error("The administrator portal has no registration."));
    return apiClient().POST("/api/v1/auth/register", {
      body: { ...body, portal },
      headers: upstreamHeaders(request, correlationId),
    });
  });
}
