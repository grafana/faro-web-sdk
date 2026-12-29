import type { ReactRouterLocation } from '../types';

import { matchRoutes } from './routerDependencies';
import type { ReactRouterV6RouteObject } from './types';

export function getRouteFromLocation(
  routes: ReactRouterV6RouteObject[],
  location: ReactRouterLocation,
  basename?: string
): string {
  if (!routes || routes.length === 0) {
    return location.pathname;
  }

  const matchedRoutes = matchRoutes(routes, location, basename);
  let pattern = '';

  for (const { route } of matchedRoutes ?? []) {
    const path = route.path;
    if (!path) {
      continue;
    }

    pattern = path.startsWith('/') ? path : `${pattern.replace(/\/+$/, '')}/${path}`;
  }

  return pattern || location.pathname;
}
