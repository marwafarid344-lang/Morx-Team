import { NextRequest } from 'next/server';
import { AuthGuard } from '@/lib/gateway/security/auth-guard';
import { RateLimiter } from '@/lib/gateway/core/rate-limiter';
import { ProviderOrchestrator } from '@/lib/gateway/core/orchestrator';
import { Normalizer } from '@/lib/gateway/core/normalizer';
import { UnifiedMultiRouteResponse } from '@/lib/gateway/types/services';

export const dynamic = 'force-dynamic';

function hasValidCoords(pt: any): boolean {
  if (!pt || typeof pt !== 'object') return false;
  const lat = Number(pt.lat ?? pt.latitude);
  const lng = Number(pt.lng ?? pt.lon ?? pt.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng);
}

export async function POST(request: NextRequest) {
  const auth = await AuthGuard.verify(request, 'routing');
  if (!auth.authenticated || !auth.context) {
    return Normalizer.error({
      service: 'routing',
      statusCode: auth.statusCode || 401,
      errors: [auth.error!],
    });
  }

  const rate = RateLimiter.checkClientLimit(auth.context.client);
  if (!rate.allowed) {
    return Normalizer.error({
      service: 'routing',
      statusCode: 429,
      errors: [rate.error!],
    });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Normalizer.error({
      service: 'routing',
      statusCode: 400,
      errors: [
        {
          code: 'INVALID_JSON_BODY',
          message: 'Request body must be a valid JSON object.',
          retryable: false,
        },
      ],
    });
  }

  const { origin, destination, intermediateStops, stops, optimizeOrder, no_cache } = body || {};

  if (!hasValidCoords(origin) || !hasValidCoords(destination)) {
    return Normalizer.error({
      service: 'routing',
      statusCode: 400,
      errors: [
        {
          code: 'INVALID_OPTIMIZATION_INPUT',
          message: 'Origin and Destination coordinates (lat, lng/lon) are required.',
          retryable: false,
        },
      ],
    });
  }

  const result = await ProviderOrchestrator.execute<UnifiedMultiRouteResponse>(
    'routing',
    'optimize_multi',
    {
      origin,
      destination,
      intermediateStops: intermediateStops ?? stops ?? [],
      optimizeOrder: Boolean(optimizeOrder),
    },
    {
      specificProvider: 'osrmroute',
      allowedProviders: auth.context.client.allowedProviders,
      allowedEndpoints: auth.context.client.allowedEndpoints,
      bypassCache: !!no_cache,
      clientId: auth.context.client.id,
      endpoint: '/api/v1/routes/optimize-multi',
    }
  );

  if (!result.success || !result.data) {
    return Normalizer.error({
      service: 'routing',
      statusCode: result.error?.code?.includes('NOT_FOUND') ? 404 : 502,
      errors: [
        result.error || {
          code: 'MULTI_ROUTE_FAILED',
          message: 'Unable to calculate routes with the provided waypoints.',
        },
      ],
      provider: result.providerName,
    });
  }

  return Normalizer.success<UnifiedMultiRouteResponse>({
    service: 'routing',
    data: result.data,
    provider: result.providerName,
    cached: result.cached,
    latencyMs: result.latencyMs,
    attribution: result.meta?.attribution,
    complianceStatus: result.meta?.compliance_status,
  });
}
