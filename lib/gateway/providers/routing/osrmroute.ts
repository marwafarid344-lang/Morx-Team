import { IProvider, ProviderHealth, ProviderResult, ServiceCategory } from '../../types';
import {
  GeoJsonLineString,
  LocationPoint,
  RouteOptionDto,
  RouteStop,
  UnifiedDirections,
  UnifiedMultiRouteResponse,
  UnifiedRouteOptimization,
} from '../../types/services';
import { CircuitBreaker } from '../../core/circuit-breaker';
import { RateLimiter } from '../../core/rate-limiter';

const OSRM_BASE_URL = process.env.OSRM_BASE_URL || 'http://router.project-osrm.org';
const OSRM_USER_AGENT = 'VoyageMindApi/1.0';

function toLocationPoint(raw: any): LocationPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const lat = Number(raw.lat ?? raw.latitude);
  const lng = Number(raw.lng ?? raw.lon ?? raw.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const label = raw.label ?? raw.name ?? null;
  return {
    lat,
    lng,
    label: label !== undefined && label !== null ? String(label) : null,
  };
}

function toCoordString(points: LocationPoint[]): string {
  return points.map((p) => `${p.lng},${p.lat}`).join(';');
}

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export class OSRMRouteProvider implements IProvider {
  readonly name = 'osrmroute';
  readonly service: ServiceCategory = 'routing';
  readonly priority = 95;

  async isAvailable(): Promise<boolean> {
    return CircuitBreaker.isAllowed(this.name);
  }

  async healthCheck(): Promise<ProviderHealth> {
    const start = Date.now();
    try {
      const url = `${OSRM_BASE_URL}/route/v1/driving/29.9187,31.2001;29.9500,31.2200?overview=false`;
      const res = await fetch(url, {
        headers: {
          'User-Agent': OSRM_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(6000),
      });

      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          status: 'degraded',
          latencyMs,
          lastCheckedAt: new Date().toISOString(),
          errorMessage: `OSRM HTTP ${res.status}`,
          consecutiveFailures: 1,
        };
      }

      const data = await res.json().catch(() => null);
      if (data?.code !== 'Ok') {
        return {
          status: 'degraded',
          latencyMs,
          lastCheckedAt: new Date().toISOString(),
          errorMessage: data?.message || `OSRM returned code "${data?.code}"`,
          consecutiveFailures: 1,
        };
      }

      return {
        status: 'healthy',
        latencyMs,
        lastCheckedAt: new Date().toISOString(),
        consecutiveFailures: 0,
      };
    } catch (err: any) {
      return {
        status: 'unhealthy',
        latencyMs: Date.now() - start,
        lastCheckedAt: new Date().toISOString(),
        errorMessage: err.message,
        consecutiveFailures: 1,
      };
    }
  }

  /**
   * Fetch JSON from OSRM with consistent User-Agent and timeout.
   */
  private async fetchOsrmJson(url: string): Promise<{ ok: boolean; status: number; data: any }> {
    const res = await fetch(url, {
      headers: {
        'User-Agent': OSRM_USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });

    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  /**
   * Uses OSRM Trip service to compute optimal stop order (1-based indices into `stops`),
   * keeping `origin` first and `destination` last. Mirrors VoyageMind.routes TryFindBestStopOrderAsync.
   */
  private async tryFindBestStopOrder(
    origin: LocationPoint,
    stops: LocationPoint[],
    destination: LocationPoint
  ): Promise<number[] | null> {
    const all = [origin, ...stops, destination];
    const url = `${OSRM_BASE_URL}/trip/v1/driving/${toCoordString(
      all
    )}?source=first&destination=last&roundtrip=false&overview=false`;

    try {
      const { ok, data } = await this.fetchOsrmJson(url);
      if (!ok || data?.code !== 'Ok' || !Array.isArray(data?.waypoints)) {
        return null;
      }

      const positions: number[] = data.waypoints.map((w: any) => Number(w.waypoint_index));
      if (positions.length !== all.length) return null;
      if (positions[0] !== 0 || positions[positions.length - 1] !== all.length - 1) return null;

      return Array.from({ length: stops.length }, (_, idx) => idx + 1).sort(
        (a, b) => positions[a] - positions[b]
      );
    } catch {
      return null;
    }
  }

  /**
   * Build RouteOptionDto candidates from OSRM `routes` array.
   */
  private buildRouteCandidates(routes: any[], visitingOrder: LocationPoint[]): RouteOptionDto[] {
    return routes.map((r: any, idx: number) => {
      const distKm = roundTo(Number(r.distance || 0) / 1000.0, 2);
      const durMins = roundTo(Number(r.duration || 0) / 60.0, 1);
      const rawCoords = Array.isArray(r.geometry?.coordinates) ? r.geometry.coordinates : [];
      const coordinates: [number, number][] = rawCoords.map((pt: any) => [
        Number(pt[0]),
        Number(pt[1]),
      ]);
      const geometry: GeoJsonLineString = {
        type: 'LineString',
        coordinates,
      };

      return {
        category: `Option ${idx + 1}`,
        distanceKm: distKm,
        durationMinutes: durMins,
        visitingOrder,
        geometry,
      };
    });
  }

  /**
   * Normalize coordinate inputs into OSRM's required "lon,lat;lon,lat" string.
   */
  private normalizeCoordinates(params: Record<string, unknown>): string | null {
    if (params.coordinates && typeof params.coordinates === 'string') {
      return params.coordinates.trim();
    }

    const origin = params.origin as string | undefined;
    const destination = params.destination as string | undefined;

    if (origin && destination) {
      const parsePoint = (pt: string): string => {
        const parts = pt.split(',').map((p) => p.trim());
        if (parts.length === 2) {
          const p0 = parseFloat(parts[0]);
          const p1 = parseFloat(parts[1]);
          if (!Number.isNaN(p0) && !Number.isNaN(p1)) {
            // If first coordinate exceeds latitude range [-90, 90], treat as lon,lat; otherwise lat,lon
            if (Math.abs(p0) > 90) {
              return `${p0},${p1}`;
            }
            return `${p1},${p0}`;
          }
        }
        return pt;
      };

      return `${parsePoint(origin)};${parsePoint(destination)}`;
    }

    return null;
  }

  /**
   * Port of VoyageMind.routes OsrmRouteOptimizationService.CalculateMapRoutesAsync.
   */
  private async executeOptimizeMulti<T>(
    params: Record<string, unknown>,
    start: number
  ): Promise<ProviderResult<T>> {
    const origin = toLocationPoint(params.origin);
    const destination = toLocationPoint(params.destination);

    if (!origin || !destination) {
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: 0,
        error: {
          code: 'INVALID_PARAMETERS',
          message: 'Origin and Destination coordinates (lat, lng/lon) are required.',
          provider: this.name,
          retryable: false,
        },
      };
    }

    const rawStops = Array.isArray(params.intermediateStops)
      ? params.intermediateStops
      : Array.isArray(params.stops)
      ? params.stops
      : [];
    const stops: LocationPoint[] = rawStops
      .map(toLocationPoint)
      .filter((p): p is LocationPoint => p !== null);

    let stopOrder = Array.from({ length: stops.length }, (_, idx) => idx + 1);
    let orderOptimized = false;
    const shouldOptimize = Boolean(params.optimizeOrder);

    if (shouldOptimize && stops.length >= 2) {
      const best = await this.tryFindBestStopOrder(origin, stops, destination);
      if (best) {
        stopOrder = best;
        orderOptimized = true;
      }
    }

    const waypoints: LocationPoint[] = [
      origin,
      ...stopOrder.map((n) => stops[n - 1]),
      destination,
    ];

    const url = `${OSRM_BASE_URL}/route/v1/driving/${toCoordString(
      waypoints
    )}?overview=full&geometries=geojson&alternatives=true`;

    const { ok, status, data: rawData } = await this.fetchOsrmJson(url);
    const latencyMs = Date.now() - start;

    if (!ok) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs,
        error: {
          code: `OSRM_HTTP_${status}`,
          message: rawData?.message || `OSRM returned status ${status}`,
          provider: this.name,
          details: rawData,
          retryable: status >= 500,
        },
      };
    }

    if (rawData?.code !== 'Ok' || !Array.isArray(rawData?.routes) || rawData.routes.length === 0) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs,
        error: {
          code: 'ROUTE_NOT_FOUND',
          message: rawData?.message || 'Unable to calculate routes with the provided waypoints.',
          provider: this.name,
          details: rawData,
          retryable: false,
        },
      };
    }

    CircuitBreaker.recordSuccess(this.name);
    const candidates = this.buildRouteCandidates(rawData.routes, waypoints);

    const fastestCandidate = candidates.reduce((best, curr) =>
      curr.durationMinutes < best.durationMinutes ? curr : best
    );
    const shortestCandidate = candidates.reduce((best, curr) =>
      curr.distanceKm < best.distanceKm ? curr : best
    );

    const response: UnifiedMultiRouteResponse = {
      success: true,
      fastest: { ...fastestCandidate, category: 'FASTEST' },
      shortest: { ...shortestCandidate, category: 'SHORTEST' },
      allCandidates: candidates,
      orderOptimized,
      stopOrder,
    };

    return {
      success: true,
      data: response as unknown as T,
      providerName: this.name,
      latencyMs,
      meta: {
        engine: 'Project OSRM (router.project-osrm.org)',
        candidates_count: candidates.length,
        order_optimized: orderOptimized,
        license: 'ODbL OpenStreetMap',
      },
    };
  }

  /**
   * Multi-stop route optimization matching Morx UnifiedRouteOptimization contract.
   */
  private async executeOptimize<T>(
    params: Record<string, unknown>,
    start: number
  ): Promise<ProviderResult<T>> {
    const origin = toLocationPoint(params.origin);
    const rawStops = Array.isArray(params.stops) ? (params.stops as RouteStop[]) : [];
    const destination = toLocationPoint(params.destination) || origin;

    if (!origin || rawStops.length === 0 || !destination) {
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: 0,
        error: {
          code: 'INVALID_PARAMETERS',
          message: 'Origin and at least one stop are required for route optimization.',
          provider: this.name,
          retryable: false,
        },
      };
    }

    const stopPoints: LocationPoint[] = [];
    const validStops: RouteStop[] = [];
    for (const s of rawStops) {
      const pt = toLocationPoint(s);
      if (pt) {
        stopPoints.push(pt);
        validStops.push(s);
      }
    }

    if (stopPoints.length === 0) {
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: 0,
        error: {
          code: 'INVALID_PARAMETERS',
          message: 'Stops must contain valid lat and lon/lng coordinates.',
          provider: this.name,
          retryable: false,
        },
      };
    }

    let stopOrder = Array.from({ length: stopPoints.length }, (_, idx) => idx + 1);
    if (stopPoints.length >= 2) {
      const best = await this.tryFindBestStopOrder(origin, stopPoints, destination);
      if (best) stopOrder = best;
    }

    const orderedStops = stopOrder.map((n) => validStops[n - 1]);
    const waypoints: LocationPoint[] = [origin, ...stopOrder.map((n) => stopPoints[n - 1]), destination];

    const url = `${OSRM_BASE_URL}/route/v1/driving/${toCoordString(
      waypoints
    )}?overview=false&alternatives=false`;
    const { ok, status, data: rawData } = await this.fetchOsrmJson(url);
    const latencyMs = Date.now() - start;

    if (!ok || rawData?.code !== 'Ok' || !Array.isArray(rawData?.routes) || rawData.routes.length === 0) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs,
        error: {
          code: ok ? 'ROUTE_NOT_FOUND' : `OSRM_HTTP_${status}`,
          message: rawData?.message || 'OSRM route optimization failed.',
          provider: this.name,
          retryable: status >= 500,
        },
      };
    }

    CircuitBreaker.recordSuccess(this.name);
    const primaryRoute = rawData.routes[0];
    const optimizedOrder = orderedStops.map((s, idx) => s.id || `STOP_${idx + 1}`);
    const legs: UnifiedRouteOptimization['legs'] = (primaryRoute.legs || []).map(
      (leg: any, idx: number) => ({
        from_id: idx === 0 ? 'ORIGIN' : optimizedOrder[idx - 1] || `STOP_${idx}`,
        to_id: idx < optimizedOrder.length ? optimizedOrder[idx] : 'DESTINATION',
        distance_meters: Math.round(leg.distance || 0),
        duration_seconds: Math.round(leg.duration || 0),
      })
    );

    const result: UnifiedRouteOptimization = {
      optimized_order: optimizedOrder,
      total_distance_meters: Math.round(primaryRoute.distance || 0),
      total_duration_seconds: Math.round(primaryRoute.duration || 0),
      algorithm: 'osrm_trip',
      provider: this.name,
      legs,
    };

    return {
      success: true,
      data: result as unknown as T,
      providerName: this.name,
      latencyMs,
      meta: {
        engine: 'Project OSRM (router.project-osrm.org)',
        license: 'ODbL OpenStreetMap',
      },
    };
  }

  /**
   * Turn-by-turn directions & route geometry using Project OSRM.
   */
  private async executeDirections<T>(
    params: Record<string, unknown>,
    start: number
  ): Promise<ProviderResult<T>> {
    const coords = this.normalizeCoordinates(params);
    if (!coords) {
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: 0,
        error: {
          code: 'INVALID_PARAMETERS',
          message:
            'OSRM requires "coordinates" (lon1,lat1;lon2,lat2) or "origin" and "destination".',
          provider: this.name,
          retryable: false,
        },
      };
    }

    const profile = (params.profile as string) || (params.mode as string) || 'driving';
    const overview = (params.overview as string) || 'full';
    const geometries = (params.geometries as string) || 'geojson';
    const steps = params.steps !== undefined ? Boolean(params.steps) : true;
    const alternatives =
      params.alternatives !== undefined ? String(params.alternatives) : 'true';

    const url = `${OSRM_BASE_URL}/route/v1/${profile}/${coords}?overview=${overview}&geometries=${geometries}&steps=${steps}&alternatives=${alternatives}`;
    const { ok, status, data: rawData } = await this.fetchOsrmJson(url);
    const latencyMs = Date.now() - start;

    if (!ok) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs,
        error: {
          code: `OSRM_HTTP_${status}`,
          message: rawData?.message || `OSRM returned status ${status}`,
          provider: this.name,
          details: rawData,
          retryable: status >= 500,
        },
      };
    }

    if (rawData?.code !== 'Ok' || !Array.isArray(rawData?.routes) || rawData.routes.length === 0) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs,
        error: {
          code: 'ROUTE_NOT_FOUND',
          message: rawData?.message || 'No feasible route found between provided coordinates.',
          provider: this.name,
          details: rawData,
          retryable: false,
        },
      };
    }

    CircuitBreaker.recordSuccess(this.name);

    const primaryRoute = rawData.routes[0];
    const distanceMeters = Math.round(primaryRoute.distance || 0);
    const durationSeconds = Math.round(primaryRoute.duration || 0);

    const unifiedSteps: any[] = [];
    for (const leg of primaryRoute.legs || []) {
      for (const s of leg.steps || []) {
        unifiedSteps.push({
          instruction: s.maneuver?.type
            ? `${s.maneuver.type} ${s.maneuver.modifier || ''} ${
                s.name ? 'onto ' + s.name : ''
              }`.trim()
            : s.name || 'Continue on route',
          distance_meters: Math.round(s.distance || 0),
          duration_seconds: Math.round(s.duration || 0),
          distanceMeters: Math.round(s.distance || 0),
          durationSeconds: Math.round(s.duration || 0),
          name: s.name || '',
          mode: s.mode || profile,
        });
      }
    }

    const visitingOrder: LocationPoint[] = (rawData.waypoints || [])
      .filter((w: any) => Array.isArray(w.location) && w.location.length >= 2)
      .map((w: any) => ({
        lat: Number(w.location[1]),
        lng: Number(w.location[0]),
        label: w.name || null,
      }));

    const candidates =
      geometries === 'geojson' ? this.buildRouteCandidates(rawData.routes, visitingOrder) : undefined;
    const fastest = candidates
      ? {
          ...candidates.reduce((best, curr) =>
            curr.durationMinutes < best.durationMinutes ? curr : best
          ),
          category: 'FASTEST',
        }
      : undefined;
    const shortest = candidates
      ? {
          ...candidates.reduce((best, curr) =>
            curr.distanceKm < best.distanceKm ? curr : best
          ),
          category: 'SHORTEST',
        }
      : undefined;

    const normalized: UnifiedDirections = {
      origin: (params.origin as string) || rawData.waypoints?.[0]?.name || coords.split(';')[0],
      destination:
        (params.destination as string) || rawData.waypoints?.[1]?.name || coords.split(';')[1],
      distance_meters: distanceMeters,
      duration_seconds: durationSeconds,
      distanceMeters,
      distanceFormatted:
        distanceMeters >= 1000
          ? `${(distanceMeters / 1000).toFixed(1)} km`
          : `${distanceMeters} m`,
      durationSeconds,
      durationFormatted:
        durationSeconds >= 3600
          ? `${Math.floor(durationSeconds / 3600)}h ${Math.round((durationSeconds % 3600) / 60)}m`
          : `${Math.round(durationSeconds / 60)} mins`,
      polyline: typeof primaryRoute.geometry === 'string' ? primaryRoute.geometry : undefined,
      geometry: primaryRoute.geometry,
      steps: unifiedSteps,
      waypoints: rawData.waypoints || [],
      ...(fastest ? { fastest } : {}),
      ...(shortest ? { shortest } : {}),
      ...(candidates ? { allCandidates: candidates } : {}),
    };

    return {
      success: true,
      data: normalized as unknown as T,
      providerName: this.name,
      latencyMs,
      meta: {
        profile,
        waypoints_count: rawData.waypoints?.length || 2,
        candidates_count: rawData.routes.length,
        engine: 'Project OSRM (router.project-osrm.org)',
        license: 'ODbL OpenStreetMap',
      },
    };
  }

  async execute<T>(
    operation: string,
    params: Record<string, unknown>
  ): Promise<ProviderResult<T>> {
    if (!CircuitBreaker.isAllowed(this.name)) {
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: 0,
        error: {
          code: 'CIRCUIT_BREAKER_OPEN',
          message: `Circuit breaker is OPEN for provider "${this.name}".`,
          provider: this.name,
          retryable: true,
        },
      };
    }

    RateLimiter.recordProviderCall(this.name, 1);
    const start = Date.now();

    try {
      if (operation === 'optimize_multi') {
        return await this.executeOptimizeMulti<T>(params, start);
      }
      if (operation === 'optimize') {
        return await this.executeOptimize<T>(params, start);
      }
      if (operation === 'directions' || operation === 'route') {
        return await this.executeDirections<T>(params, start);
      }

      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: Date.now() - start,
        error: {
          code: 'UNSUPPORTED_OPERATION',
          message: `Operation "${operation}" is not supported by provider "${this.name}".`,
          provider: this.name,
          retryable: false,
        },
      };
    } catch (err: any) {
      CircuitBreaker.recordFailure(this.name);
      return {
        success: false,
        data: null,
        providerName: this.name,
        latencyMs: Date.now() - start,
        error: {
          code: 'PROVIDER_NETWORK_ERROR',
          message:
            err?.message || 'Network timeout or connection failure communicating with OSRM.',
          provider: this.name,
          retryable: true,
        },
      };
    }
  }
}
