import type { AxiosError } from 'axios';
import { MediaWikiApiError } from '../types.js';

/** A lost response can mean the wiki already committed the write. Only replay reads. */
export async function wikiRequest<T>(
  wiki: string,
  method: string,
  operation: string,
  retryDelayMs: number,
  send: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      // Explicit API rejections (including expired sessions) are handled by the caller.
      if (error instanceof MediaWikiApiError) throw error;

      const { message, response } = error as AxiosError<{ errorKey?: string }>;
      const status = response?.status;
      const transient = status === undefined || status === 429 || status >= 500;
      if (method === 'GET' && transient && attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, 2 ** (attempt - 1) * retryDelayMs));
        continue;
      }

      const label = `${method} ${operation}`;
      if (method !== 'GET' && (transient || status === 408)) {
        throw MediaWikiApiError.uncertainWrite(wiki, label, message, status);
      }
      throw new MediaWikiApiError(message, wiki, label, status, response?.data?.errorKey);
    }
  }
}
