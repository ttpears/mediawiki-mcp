import { describe, expect, it, vi } from 'vitest';
import { registerPageTools } from '../../src/tools/page-tools.js';
import { MediaWikiApiError } from '../../src/types.js';

function fixture() {
  const getPageContent = vi.fn().mockResolvedValue({
    wiki: 'Docs', revision: 42, content: '== Current ==\nNotes\nOriginal\n',
  });
  const editPage = vi.fn().mockResolvedValue({
    wiki: 'Docs', result: { result: 'Success', title: 'Page', newrevid: 43 },
  });
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
  let update!: Handler;
  const server = {
    tool(name: string, _description: string, _schema: unknown, handler: Handler) {
      if (name === 'update-page') update = handler;
    },
  };
  registerPageTools(server as never, { orchestrator: { getPageContent, editPage } as never, sessionUser: 'Editor' });
  return {
    run: (args: Record<string, unknown>) => update({ title: 'Page', summary: 'Change', ...args }),
    editPage, getPageContent,
  };
}

describe('update-page', () => {
  it.each([
    { section: 0, append: 'Wrong mode' },
    { content: 'Replacement', prepend: 'Wrong mode' },
    { diff: '' },
    { diff: 'Not a patch' },
    { diff: '@@ -1,5 +1,5 @@\n-Original\n+New\n' },
    { diff: '@@ -1,3 +1,3 @@\n == Stale ==\n Notes\n-Original\n+New\n' },
    { diff: '--- a\n+++ a\n@@ -3 +3 @@\n-Original\n+New\n--- b\n+++ b\n@@ -1 +1 @@\n-X\n+Y\n' },
  ])('rejects invalid or mismatched edits without writing %j', async args => {
    const { run, editPage } = fixture();
    expect((await run(args)).isError).toBe(true);
    expect(editPage).not.toHaveBeenCalled();
  });

  it('pins a patch to the resolved wiki and revision and surfaces a concurrent edit', async () => {
    const { run, editPage } = fixture();
    editPage.mockRejectedValueOnce(new MediaWikiApiError('Conflict', 'Docs', 'edit', undefined, 'editconflict'));
    const result = await run({ diff: '@@ -3 +3 @@\n-Original\n+New\n' });
    expect(editPage).toHaveBeenCalledExactlyOnceWith('Page', expect.objectContaining({
      wiki: 'Docs', baseRevision: 42, text: '== Current ==\nNotes\nNew\n',
    }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('get-page');
  });

  it('preserves lead-section edits, intentional empty content and session attribution', async () => {
    const { run, editPage } = fixture();
    await run({ section: 0, content: '', base_revision: 42, user: 'Other' });
    expect(editPage).toHaveBeenCalledExactlyOnceWith('Page', expect.objectContaining({
      section: 0, text: '', baseRevision: 42, summary: 'Change (on behalf of Editor)',
    }));
  });

  it('keeps unguarded appends atomic without a read', async () => {
    const { run, editPage, getPageContent } = fixture();
    await run({ append: 'More' });
    expect(getPageContent).not.toHaveBeenCalled();
    expect(editPage).toHaveBeenCalledExactlyOnceWith('Page', expect.objectContaining({ appendText: 'More' }));
  });
});
