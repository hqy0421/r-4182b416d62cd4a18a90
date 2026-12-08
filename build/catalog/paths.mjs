export function routePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new Error('A route needs an absolute catalogue path');
  }
  const segments = value.split('/').filter(Boolean);
  for (const segment of segments) {
    if (!/^[a-z][a-z0-9-]*$/.test(segment)) {
      throw new Error('Invalid catalogue segment: ' + segment);
    }
  }
  return '/' + segments.join('/');
}

export function pathSegments(path) {
  const normalized = routePath(path);
  return normalized === '/' ? [] : normalized.slice(1).split('/');
}

export function parentPath(path) {
  const segments = pathSegments(path);
  if (!segments.length) {
    return null;
  }
  segments.pop();
  return '/' + segments.join('/');
}

// A catalogue volume (分册) is the top-level branch that owns a page:
// '/survey/levels' and '/survey/transects/peg-book' both belong to '/survey',
// while the cover '/' is its own root volume.
export function volumePath(path) {
  const segments = pathSegments(path);
  return segments.length === 0 ? '/' : '/' + segments[0];
}

export function sameVolume(a, b) {
  return volumePath(a) === volumePath(b);
}

export function containsPath(prefix, candidate) {
  const root = routePath(prefix);
  const path = routePath(candidate);
  return root === '/' || root === path || path.startsWith(root + '/');
}

export function prefixes(path) {
  const result = ['/'];
  let current = '';
  for (const segment of pathSegments(path)) {
    current += '/' + segment;
    result.push(current);
  }
  return result;
}

export function pathFromAddress(href) {
  const url = new URL(href);
  if (!url.hash || url.hash === '#') {
    return '/';
  }
  return routePath(url.hash.slice(1));
}

export function routeAddress(href, path) {
  const url = new URL(href);
  url.hash = routePath(path);
  return url.toString();
}
