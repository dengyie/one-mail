import { encodeHeaderFilename, safeHeaderValue } from '../utils/headers';
import { apiFetch } from './clients';

const UPLOAD_TIMEOUT_MS = 180_000;
const DELETE_TIMEOUT_MS = 30_000;

export const uploadOutboundAttachment = async (file, options = {}) => {
    if (!file || typeof file.size !== 'number') {
        throw new Error('attachment file is required');
    }
    const name = encodeHeaderFilename(file.name);
    const mimeType = safeHeaderValue(file.type) || 'application/octet-stream';
    // Never set Forbidden Header 'content-length' in browser XHR/Fetch.
    return apiFetch('/api/outbound_attachments', {
        method: 'POST',
        body: file,
        headers: {
            'Content-Type': 'application/octet-stream',
            'x-one-mail-name': name,
            'x-one-mail-mime-type': mimeType,
        },
        timeout: UPLOAD_TIMEOUT_MS,
        signal: options.signal,
        silent: options.silent ?? true,
    });
};

export const deleteOutboundAttachment = async (id, options = {}) => {
    const attachmentId = typeof id === 'string' ? id.trim() : '';
    if (!attachmentId) {
        throw new Error('attachment id is required');
    }
    try {
        return await apiFetch(`/api/outbound_attachments/${encodeURIComponent(attachmentId)}`, {
            method: 'DELETE',
            timeout: DELETE_TIMEOUT_MS,
            signal: options.signal,
            silent: options.silent ?? true,
        });
    } catch (error) {
        if (error?.status === 404 || error?.status === 409) return null;
        throw error;
    }
};
