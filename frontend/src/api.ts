export type UserRole = 'CANDIDATE' | 'ADMIN' | 'EXPERT' | 'HUB_OPERATOR' | 'DEPARTMENT';

export async function apiRequest<T>(
  url: string,
  options: RequestInit & { token?: string | null; correlationId?: string } = {}
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('content-type') && !(options.body instanceof FormData)) {
    headers.set('content-type', 'application/json');
  }
  if (options.token) {
    headers.set('authorization', `Bearer ${options.token}`);
  }
  if (options.correlationId) {
    headers.set('x-correlation-id', options.correlationId);
  }

  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    const errMsg =
      typeof parsed === 'object' && parsed && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}
