export function sessionCleanup(
  apiUrl: string,
  setCookie: string,
  request: (
    url: string,
    init: { method?: string; headers: Record<string, string>; body?: string }
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
): () => Promise<void>;
