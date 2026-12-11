function resolveApiBase(): string {
  const configured = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
  if (!configured) {
    return '/api';
  }
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

export const API_BASE = resolveApiBase();

export class ApiError extends Error {
  status: number;
  details?: any;

  constructor(message: string, status: number, details?: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem('testtruth_token');
  const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const targetUrl = `${API_BASE}${normalizedEndpoint}`;

  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Only set application/json if not uploading FormData
  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      ...options,
      headers,
    });
  } catch (networkErr: any) {
    throw new ApiError(
      networkErr?.message ||
        `Unable to reach the TestTruth API (${targetUrl}). Ensure the backend server is running.`,
      0
    );
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (!response.ok) {
    let errorData: any = {};
    if (contentType.includes('application/json')) {
      try {
        errorData = await response.json();
      } catch {
        // response not valid JSON
      }
    }

    if (response.status === 401) {
      // Token expired or invalid
      localStorage.removeItem('testtruth_token');
      localStorage.removeItem('testtruth_user');
      if (
        !window.location.pathname.startsWith('/login') &&
        !window.location.pathname.startsWith('/register') &&
        window.location.pathname !== '/'
      ) {
        window.location.href = '/login';
      }
    }

    if (response.status === 405 && !errorData.error) {
      throw new ApiError(
        `Sign-in / API request failed (HTTP 405 Method Not Allowed on ${targetUrl}). Deploy with root vercel.json (/api serverless handler) and set MONGO_URI, or configure VITE_API_URL to your live backend server.`,
        405,
        errorData.details
      );
    }

    throw new ApiError(
      errorData.error || response.statusText || `Request failed with status ${response.status}`,
      response.status,
      errorData.details
    );
  }

  if (!contentType.includes('application/json')) {
    throw new ApiError(
      `API endpoint (${targetUrl}) returned non-JSON content (${contentType || 'unknown'}). Ensure /api routes point to the backend API instead of the static SPA index.html.`,
      response.status || 502
    );
  }

  return response.json();
}
