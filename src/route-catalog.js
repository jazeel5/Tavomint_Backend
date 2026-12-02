import { staffRouteGroups, publicRouteGroups } from './routes.js';

// Derived from the same routers mounted by Express, including generated payroll
// routes. Nested operation routers are mounted at their parent's root.
function entries(router, prefix, module, authenticated) {
  return router.stack.flatMap((layer) => {
    if (layer.route) {
      const path =
        `${prefix}${layer.route.path === '/' ? '' : layer.route.path}`.replace(
          /\/$/,
          ''
        );
      return Object.keys(layer.route.methods).map((method) => ({
        method: method.toUpperCase(),
        path,
        module,
        authenticated,
      }));
    }
    return layer.handle?.stack
      ? entries(layer.handle, prefix, module, authenticated)
      : [];
  });
}

export function apiRouteCatalog() {
  return [
    {
      method: 'GET',
      path: '/api/health',
      module: 'health',
      authenticated: false,
    },
    ...[
      [publicRouteGroups, false],
      [staffRouteGroups, true],
    ].flatMap(([groups, authenticated]) =>
      groups.flatMap(({ name, path, router }) =>
        entries(router, `/api${path === '/' ? '' : path}`, name, authenticated)
      )
    ),
  ];
}

export function matchesRoute(route, method, pathname) {
  const pattern = route.path
    .split('/')
    .map((part) =>
      part.startsWith(':')
        ? '[^/]+'
        : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/');
  return route.method === method && new RegExp(`^${pattern}/?$`).test(pathname);
}
