import axios, { AxiosInstance } from 'axios';
import { wikiRequest } from './wiki-request.js';
import {
  RestPage,
  RestSearchResponse,
  RestRevision,
  RestRevisionList,
  RestFileInfo,
  MediaWikiApiError,
} from '../types.js';
import { VERSION } from '../version.js';

export class RestClient {
  private readonly client: AxiosInstance;
  private readonly wikiName: string;
  private retryDelayMs = 1000;
  private cookieProvider?: () => string[];
  private csrfTokenProvider?: () => Promise<string>;
  private bearerTokenProvider?: () => Promise<string>;

  constructor(wikiName: string, baseUrl: string) {
    this.wikiName = wikiName;

    this.client = axios.create({
      baseURL: `${baseUrl.replace(/\/+$/, '')}/rest.php/v1`,
      timeout: 30000,
      headers: {
        'User-Agent': `MediaWiki-MCP/${VERSION}`,
        'Accept': 'application/json',
      },
    });

    // Send cookies with requests (shared from ActionClient login session)
    this.client.interceptors.request.use((config) => {
      if (this.cookieProvider) {
        const cookies = this.cookieProvider();
        if (cookies.length > 0) {
          config.headers['Cookie'] = cookies.join('; ');
        }
      }
      return config;
    });

    // OAuth bearer mode: act as the authenticated user via Authorization header
    this.client.interceptors.request.use(async (config) => {
      if (this.bearerTokenProvider) {
        config.headers['Authorization'] = `Bearer ${await this.bearerTokenProvider()}`;
      }
      return config;
    });
  }

  /** Switch this client into OAuth bearer mode (see ActionClient.setBearerTokenProvider). */
  setBearerTokenProvider(provider: () => Promise<string>): void {
    this.bearerTokenProvider = provider;
  }

  /** Set a cookie provider so this client shares the ActionClient's session */
  setCookieProvider(provider: () => string[]): void {
    this.cookieProvider = provider;
  }

  /** Set a CSRF token provider for write operations (shared from ActionClient) */
  setCsrfTokenProvider(provider: () => Promise<string>): void {
    this.csrfTokenProvider = provider;
  }

  /** Override retry delay for testing */
  setRetryDelay(ms: number): void {
    this.retryDelayMs = ms;
  }

  private async request<T>(method: string, url: string, data?: unknown): Promise<T> {
    return wikiRequest(this.wikiName, method, url, this.retryDelayMs, async () => {
      const response = await this.client.request<T>({ method, url, data });
      return response.data;
    });
  }

  private async requestOrNull<T>(method: string, url: string): Promise<T | null> {
    try {
      return await this.request<T>(method, url);
    } catch (err) {
      if (err instanceof MediaWikiApiError && err.statusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async getPage(title: string): Promise<RestPage | null> {
    return this.requestOrNull<RestPage>('GET', `/page/${encodeURIComponent(title)}`);
  }

  async getPageHtml(title: string): Promise<string | null> {
    return this.requestOrNull<string>('GET', `/page/${encodeURIComponent(title)}/html`);
  }

  async search(query: string, limit: number): Promise<RestSearchResponse> {
    return this.request<RestSearchResponse>(
      'GET',
      `/search/page?q=${encodeURIComponent(query)}&limit=${limit}`
    );
  }

  async searchByPrefix(query: string, limit: number): Promise<RestSearchResponse> {
    return this.request<RestSearchResponse>(
      'GET',
      `/search/title?q=${encodeURIComponent(query)}&limit=${limit}`
    );
  }

  private async writePage(method: 'POST' | 'PUT', url: string, body: unknown): Promise<RestPage> {
    const page = await this.request<RestPage>(method, url, body);
    if (!page?.title || !page.latest?.id) {
      throw MediaWikiApiError.uncertainWrite(this.wikiName, `${method} ${url}`, 'No page revision returned');
    }
    return page;
  }

  async createPage(title: string, source: string, comment: string): Promise<RestPage> {
    const body: Record<string, unknown> = { title, source, comment };
    if (this.csrfTokenProvider) {
      body.token = await this.csrfTokenProvider();
    }
    return this.writePage('POST', '/page', body);
  }

  async updatePage(
    title: string,
    source: string,
    comment: string,
    latestRevisionId: number
  ): Promise<RestPage> {
    const body: Record<string, unknown> = {
      source,
      comment,
      latest: { id: latestRevisionId },
    };
    if (this.csrfTokenProvider) {
      body.token = await this.csrfTokenProvider();
    }
    return this.writePage('PUT', `/page/${encodeURIComponent(title)}`, body);
  }

  async getPageHistory(
    title: string,
    limit?: number,
    olderThan?: string
  ): Promise<RestRevisionList> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (olderThan) params.set('older_than', olderThan);
    const qs = params.toString();
    const url = `/page/${encodeURIComponent(title)}/history${qs ? `?${qs}` : ''}`;
    return this.request<RestRevisionList>('GET', url);
  }

  async getRevision(revisionId: number): Promise<RestRevision> {
    return this.request<RestRevision>('GET', `/revision/${revisionId}`);
  }

  async getFile(title: string): Promise<RestFileInfo | null> {
    return this.requestOrNull<RestFileInfo>('GET', `/file/${encodeURIComponent(title)}`);
  }
}
