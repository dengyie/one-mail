// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { getDownloadEmlUrl, revokeProcessedItemUrls } from '../email-parser';

describe('email parser object URL lifecycle', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('revokes only generated blob attachment URLs and clears the item', () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { revokeObjectURL });
    const item = {
      attachments: [
        { url: 'blob:https://mail.example/attachment-1' },
        { url: 'https://cdn.example/attachment-2' },
        { url: null },
      ],
    };

    revokeProcessedItemUrls(item);

    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://mail.example/attachment-1');
    expect(item.attachments).toEqual([]);
  });

  it('fills Message-ID from PostalMime without replacing a wasm body', async () => {
    vi.resetModules();
    vi.stubGlobal('Blob', class Blob {});
    const RealURL = globalThis.URL;
    vi.stubGlobal('URL', class extends RealURL {
      static createObjectURL() { return 'blob:wasm'; }
      static revokeObjectURL() {}
    });
    vi.doMock('mail-parser-wasm', () => ({
      parse_message: () => ({
        sender: 'Ada <ada@example.com>',
        subject: 'wasm subject',
        body_html: '<p>wasm body</p>',
        text: 'wasm text',
        attachments: [],
      }),
    }));
    vi.doMock('postal-mime', () => ({
      default: {
        parse: async () => ({
          messageId: '<parent@example.com>',
          inReplyTo: '<root@example.com>',
          references: '<root@example.com>',
          from: { address: 'other@example.com', name: 'Other' },
          subject: 'postal subject',
          html: '<p>postal body</p>',
          text: 'postal text',
          attachments: [],
        }),
      },
    }));
    const { processItem: parseWithMocks } = await import('../email-parser');
    const item = await parseWithMocks({ raw: 'raw-bytes', source: 'inbox' });
    expect(item.subject).toBe('wasm subject');
    expect(item.message).toBe('<p>wasm body</p>');
    expect(item.messageId).toBe('<parent@example.com>');
    expect(item.inReplyTo).toBe('<root@example.com>');
    vi.doUnmock('mail-parser-wasm');
    vi.doUnmock('postal-mime');
  });

  it('returns an empty URL when object URL APIs are unavailable', () => {
    vi.stubGlobal('URL', {});
    expect(getDownloadEmlUrl('raw eml')).toBe('');
  });

  it('falls back cleanly to PostalMime when mail-parser-wasm throws', async () => {
    vi.resetModules();
    vi.stubGlobal('Blob', class Blob {});
    vi.doMock('mail-parser-wasm', () => ({
      parse_message: () => {
        throw new Error('wasm load failed');
      },
    }));
    vi.doMock('postal-mime', () => ({
      default: {
        parse: async () => ({
          messageId: '<fallback@example.com>',
          from: { address: 'sender@example.com', name: 'Sender' },
          subject: 'Fallback subject',
          html: '<p>Fallback body</p>',
          text: 'Fallback body',
          attachments: [],
        }),
      },
    }));
    const { processItem: parseWithMocks } = await import('../email-parser');
    const item = await parseWithMocks({ raw: 'raw-bytes', source: 'inbox' });
    expect(item.subject).toBe('Fallback subject');
    expect(item.message).toBe('<p>Fallback body</p>');
    expect(item.source).toBe('Sender <sender@example.com>');
    expect(item.messageId).toBe('<fallback@example.com>');
    vi.doUnmock('mail-parser-wasm');
    vi.doUnmock('postal-mime');
  });

  it('neutralizes non-image attachment Blob MIME types and replaces wrapped cid images globally', async () => {
    vi.resetModules();
    const blobTypes = [];
    vi.stubGlobal('Blob', class FakeBlob {
      constructor(_parts, opts) {
        this.type = opts?.type;
        blobTypes.push(opts?.type);
      }
    });
    const RealURL = globalThis.URL;
    let urlCounter = 0;
    vi.stubGlobal('URL', class extends RealURL {
      static createObjectURL() { return `blob:item-${++urlCounter}`; }
      static revokeObjectURL() {}
    });
    vi.doMock('mail-parser-wasm', () => ({
      parse_message: () => ({
        sender: 'a@example.com',
        subject: 'Subj',
        body_html: '<img src="cid:img1"><img src="cid:img1"><a href="cid:evil">x</a>',
        text: '',
        attachments: [
          { content_id: '<img1>', content_type: 'image/png; name=a.png', filename: 'a.png', content: new Uint8Array([1]) },
          { content_id: '<evil>', content_type: 'text/html', filename: 'evil.html', content: new Uint8Array([2]) },
        ],
      }),
    }));
    vi.doMock('postal-mime', () => ({
      default: { parse: async () => ({ messageId: '<m@e>' }) },
    }));
    const { processItem: parseWithMocks } = await import('../email-parser');
    const item = await parseWithMocks({ raw: 'raw', source: 'inbox' });
    expect(blobTypes).toEqual(['image/png', 'application/octet-stream']);
    expect(item.message).toBe('<img src="blob:item-1"><img src="blob:item-1"><a href="cid:evil">x</a>');
    vi.doUnmock('mail-parser-wasm');
    vi.doUnmock('postal-mime');
  });
});
