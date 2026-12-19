import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { applyPatch, parsePatch } from 'diff';
import { MediaWikiApiError } from '../types.js';
import { SessionContext, isWriteAllowed, WRITE_FORBIDDEN_RESULT } from './index.js';
import { lintWikitext, formatLintWarnings } from '../wikitext-lint.js';

export function attributeSummary(summary: string, user?: string): string {
  if (!user) return summary;
  return `${summary} (on behalf of ${user})`;
}

/** Resolve the effective user: session header > tool arg > undefined */
function resolveUser(context: SessionContext, toolUser?: string): string | undefined {
  return context.sessionUser || toolUser || undefined;
}

function editError(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}

function formatEditResult(
  result: { result: string; title: string; newrevid?: number; nochange?: boolean },
  wikiName: string,
  action: string
): string {
  if (result.nochange) {
    return `No change to "${result.title}" on ${wikiName} — content was already identical.`;
  }
  return `${action} "${result.title}" on ${wikiName} (revision: ${result.newrevid})`;
}

export function registerPageTools(server: McpServer, context: SessionContext): void {
  const orchestrator = context.orchestrator;
  const hasSessionUser = !!context.sessionUser;

  // Only include user param in schema when no session user (stdio mode)
  const userSchema: Record<string, z.ZodTypeAny> = {};
  if (!hasSessionUser) {
    userSchema.user = z.string().optional().describe('Name of the person requesting this edit (for attribution in edit summary). Ask the user if not known');
  }
  server.tool(
    'get-page',
    'Retrieve a wiki page\'s full wikitext source and metadata. Returns the page title, ID, content model, latest revision ID/timestamp, and the raw wikitext source. Pass Latest Revision as base_revision to update-page when saving changes to this version.',
    {
      title: z.string().describe('Page title'),
      wiki: z.string().optional().describe('Wiki name (uses default if omitted)'),
      include_html: z.boolean().optional().default(false).describe('Include rendered HTML'),
    },
    async ({ title, wiki, include_html }) => {
      const result = await orchestrator.getPage(title, { wiki, includeHtml: include_html });

      if (!result.page) {
        return {
          content: [{ type: 'text' as const, text: `Page "${title}" not found on ${result.wiki}.` }],
        };
      }

      const page = result.page;
      const lines: string[] = [
        `Title: ${page.title}`,
        `Wiki: ${result.wiki}`,
        `Page ID: ${page.id}`,
        `Key: ${page.key}`,
        `Content Model: ${page.content_model}`,
        `Latest Revision: ${page.latest.id} (${page.latest.timestamp})`,
        `License: ${page.license.title}`,
        '',
        '--- Content ---',
        page.source ?? '(no source available)',
      ];

      if (include_html && result.html) {
        lines.push('', '--- HTML ---', result.html);
      }

      // Lint wikitext for legacy patterns
      if (page.source && page.content_model === 'wikitext') {
        const warnings = lintWikitext(page.source);
        const lintOutput = formatLintWarnings(warnings);
        if (lintOutput) {
          lines.push(lintOutput);
        }
      }

      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    }
  );

  // Read-only sessions (OAuth user without the Entra write role) don't get the
  // write tools registered at all. get-page above is the only read tool here.
  if (!isWriteAllowed(context)) return;

  server.tool(
    'create-page',
    'Create a new wiki page with wikitext content. The page must not already exist — use update-page to modify existing pages.',
    {
      title: z.string().describe('Page title'),
      content: z.string().describe('Page content (wikitext)'),
      summary: z.string().describe('Edit summary'),
      ...userSchema,
      wiki: z.string().optional().describe('Wiki name (uses default if omitted)'),
    },
    async (args) => {
      if (!isWriteAllowed(context)) return WRITE_FORBIDDEN_RESULT;
      const user = resolveUser(context, (args as Record<string, unknown>).user as string | undefined);
      const result = await orchestrator.createPage(args.title, args.content, attributeSummary(args.summary, user), { wiki: args.wiki });
      return {
        content: [{
          type: 'text' as const,
          text: `Page "${result.page.title}" created on ${result.wiki} (id: ${result.page.id}, revision: ${result.page.latest.id})`,
        }],
      };
    }
  );

  server.tool(
    'update-page',
    `Update an existing wiki page. For edits based on a read, pass the Latest Revision number from get-page as base_revision. If the page changed, read it again and review the changes before retrying.

EDIT MODES (use exactly one):
• diff: Preferred for targeted edits. Provide a unified diff (with @@ hunk headers and context lines) — the server fetches current content, applies the patch, and saves. Best for surgical changes to large pages.
• section + content: Edit a single section by number (0 = lead section). Only that section is replaced.
• append: Add text to the end of the page without reading current content first.
• prepend: Add text to the beginning of the page without reading current content first.
• content: Full page replacement. Avoid for large pages — use diff instead.

WIKITEXT STYLE GUIDE — when writing or updating wikitext, use modern syntax:
• Tables: {| class="wikitable" with |- row separators (not |---- or border="1" or HTML <table>)
• Bold/italic: '''bold''' and ''italic'' (not <b>/<i>)
• Headings: == Level 2 == through ====== Level 6 ====== (skip level 1)
• Lists: * bullets, # numbered, ; and : for definition lists
• Links: [URL description] for external (not bare URLs)
• Avoid deprecated tags: <center>, <font>, <tt>, <strike>, <big>, <u>
• Avoid deep colon indentation (::), excessive <br>, inline CSS on divs`,
    {
      title: z.string().describe('Page title'),
      content: z.string().optional().describe('Full page content for complete replacement. Avoid for large pages — use diff instead'),
      diff: z.string().optional().describe('Unified diff to apply to the page. Server fetches current content, applies the patch, and submits. Use standard unified diff format with @@ hunk headers. Context lines help match the right location'),
      base_revision: z.number().int().positive().optional().describe('Latest Revision ID from get-page. Reject the edit if that revision is no longer current'),
      section: z.number().int().nonnegative().optional().describe('Section number to edit (0 = lead section). Use with content to replace only that section'),
      append: z.string().optional().describe('Text to append to the end of the page'),
      prepend: z.string().optional().describe('Text to prepend to the beginning of the page'),
      summary: z.string().describe('Edit summary'),
      ...userSchema,
      wiki: z.string().optional().describe('Wiki name (uses default if omitted)'),
    },
    async (args) => {
      if (!isWriteAllowed(context)) return WRITE_FORBIDDEN_RESULT;
      const { title, content, diff, section, append, prepend, summary, wiki, base_revision } = args;
      const user = resolveUser(context, (args as Record<string, unknown>).user as string | undefined);
      if (section !== undefined && content === undefined) {
        return editError('A section edit requires content. Use section 0 for the lead.');
      }
      const modes = [content, diff, append, prepend].filter(value => value !== undefined);
      if (modes.length !== 1) {
        return editError('Specify exactly one edit mode — content, section with content, diff, append, or prepend.');
      }

      // A guarded edit must target the reviewed revision, even if MediaWiki could
      // auto-merge it. Pin the resolved wiki and revision for the subsequent write.
      const page = diff !== undefined || base_revision !== undefined
        ? await orchestrator.getPageContent(title, { wiki })
        : undefined;
      if (page === null) return editError(`Page "${title}" not found. Use create-page for a new page.`);
      if (base_revision !== undefined && page?.revision !== base_revision) {
        return editError(`Edit conflict. Expected revision ${base_revision}, found ${page?.revision}. Call get-page and review the changes before retrying.`);
      }

      let text = content;
      if (diff !== undefined && page) {
        let patched: string | false;
        try {
          const patches = parsePatch(diff);
          if (patches.length !== 1 || !patches[0].hunks.some(h => h.lines.some(line => /^[+-]/.test(line)))) {
            return editError('Supply a unified diff for one page with @@ hunk headers and changed lines.');
          }
          patched = applyPatch(page.content, patches[0], { fuzzFactor: 0 });
        } catch {
          return editError('Invalid unified diff. Check the @@ hunk headers and line counts.');
        }
        if (patched === false) {
          return editError('Diff context does not match. Call get-page and regenerate the patch against the current source.');
        }
        text = patched;
      }

      try {
        const result = await orchestrator.editPage(title, {
          wiki: page?.wiki ?? wiki,
          text,
          section,
          appendText: append,
          prependText: prepend,
          summary: attributeSummary(summary, user),
          baseRevision: page?.revision,
        });
        const action = section !== undefined ? `Updated section ${section} of`
          : append !== undefined ? 'Appended to' : prepend !== undefined ? 'Prepended to' : 'Updated';
        return {
          content: [{ type: 'text' as const, text: formatEditResult(result.result, result.wiki, action) }],
        };
      } catch (error) {
        if (error instanceof MediaWikiApiError && error.apiErrorCode === 'editconflict') {
          return editError('Edit conflict while saving. Call get-page and review the changes before retrying.');
        }
        throw error;
      }
    }
  );

  server.tool(
    'delete-page',
    'Delete a wiki page permanently. This requires admin/sysop rights on the wiki.',
    {
      title: z.string().describe('Page title to delete'),
      reason: z.string().optional().describe('Reason for deletion'),
      ...userSchema,
      wiki: z.string().optional().describe('Wiki name (uses default if omitted)'),
    },
    async (args) => {
      if (!isWriteAllowed(context)) return WRITE_FORBIDDEN_RESULT;
      const user = resolveUser(context, (args as Record<string, unknown>).user as string | undefined);
      const { title, reason, wiki } = args;
      const attrReason = attributeSummary(reason ?? 'Deleted via MCP', user);
      const result = await orchestrator.deletePage(title, { wiki, reason: attrReason });
      return {
        content: [{ type: 'text' as const, text: `Page "${title}" deleted on ${result.wiki}.` }],
      };
    }
  );

  server.tool(
    'undelete-page',
    'Restore a previously deleted wiki page. This requires admin/sysop rights on the wiki.',
    {
      title: z.string().describe('Page title to restore'),
      reason: z.string().optional().describe('Reason for restoring the page'),
      ...userSchema,
      wiki: z.string().optional().describe('Wiki name (uses default if omitted)'),
    },
    async (args) => {
      if (!isWriteAllowed(context)) return WRITE_FORBIDDEN_RESULT;
      const user = resolveUser(context, (args as Record<string, unknown>).user as string | undefined);
      const { title, reason, wiki } = args;
      const attrReason = attributeSummary(reason ?? 'Restored via MCP', user);
      const result = await orchestrator.undeletePage(title, attrReason, { wiki });
      return {
        content: [{ type: 'text' as const, text: `Page "${title}" restored on ${result.wiki}.` }],
      };
    }
  );
}
