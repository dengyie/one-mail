import PostalMime from 'postal-mime';

function humanFileSize(size) {
    const i = size === 0 ? 0 : Math.floor(Math.log(size) / Math.log(1024));
    return parseFloat((size / Math.pow(1024, i)).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

function revokeBlobUrl(url) {
    if (
        typeof url !== 'string' ||
        !url.startsWith('blob:') ||
        typeof URL === 'undefined' ||
        typeof URL.revokeObjectURL !== 'function'
    ) {
        return;
    }
    URL.revokeObjectURL(url);
}

const SAFE_IMAGE_MIME = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
]);

function normalizeMimeType(raw) {
    return String(raw || '').split(';')[0].trim().toLowerCase();
}

function normalizeContentId(raw) {
    return String(raw || '').replace(/^<|>$/g, '').trim();
}

export function revokeProcessedItemUrls(item) {
    if (!item || !Array.isArray(item.attachments)) return;
    for (const attachment of item.attachments) {
        revokeBlobUrl(attachment?.url);
    }
    item.attachments = [];
}

export async function processItem(item) {
    revokeProcessedItemUrls(item);
    // Try to parse the email using mail-parser-wasm
    item.originalSource = item.source;
    let postalParsed = null;
    try {
        const { parse_message } = await import('mail-parser-wasm');
        const parsedEmail = parse_message(item.raw);
        item.source = parsedEmail.sender || item.source;
        item.subject = parsedEmail.subject || '';
        item.message = parsedEmail.body_html || parsedEmail.text || '';
        item.text = parsedEmail.text || '';
        // wasm drops Message-ID. Keep the stored header when the list/detail
        // row already has it, so a reply can still set In-Reply-To.
        if (!item.messageId && typeof item.message_id_header === 'string') {
            item.messageId = item.message_id_header;
        }
        // wasm never exposes Message-ID. When the row also lacks the stored
        // header, parse with PostalMime only to fill the threading fields and
        // Keep the wasm body and attachments when only threading fields came from PostalMime.
        if (!item.messageId && item.raw) {
            try {
                postalParsed = await PostalMime.parse(item.raw);
                if (postalParsed.messageId) item.messageId = postalParsed.messageId;
                if (postalParsed.inReplyTo) item.inReplyTo = postalParsed.inReplyTo;
                if (postalParsed.references) item.references = postalParsed.references;
            } catch (headerError) {
                console.log('Error reading Message-ID with PostalMime');
                console.error(headerError);
            }
        }
        item.attachments = parsedEmail.attachments?.map((a_item) => {
            const normalizedMime = normalizeMimeType(a_item.content_type);
            const isSafeImage = SAFE_IMAGE_MIME.has(normalizedMime);
            const blob = new Blob(
                [a_item.content],
                { type: isSafeImage ? normalizedMime : 'application/octet-stream' }
            );
            const blob_url = URL.createObjectURL(blob);
            const cid = normalizeContentId(a_item.content_id);
            if (isSafeImage && cid.length > 0 && typeof item.message === 'string') {
                item.message = item.message.replaceAll(`cid:${cid}`, blob_url);
            }
            return {
                id: cid || Math.random().toString(36).substring(2, 15),
                filename: a_item.filename || cid || "",
                size: humanFileSize(a_item.content?.length || 0),
                url: blob_url,
                blob: blob
            }
        }) || [];
    } catch (error) {
        console.log('Error parsing email with mail-parser-wasm');
        console.error(error);
    }
    if (item.subject && item.subject.length > 0 && item.message && item.message.length > 0) {
        return item;
    }
    revokeProcessedItemUrls(item);
    // Fallback to PostalMime
    try {
        const parsedEmail = postalParsed || await PostalMime.parse(item.raw);
        const fromAddr = parsedEmail.from?.address || '';
        const fromName = parsedEmail.from?.name || '';
        item.source = fromAddr || item.source;
        if (fromAddr && fromName) {
            item.source = `${fromName} <${fromAddr}>`;
        }
        item.subject = parsedEmail.subject || 'No Subject';
        item.messageId = parsedEmail.messageId || '';
        item.inReplyTo = parsedEmail.inReplyTo || '';
        item.references = parsedEmail.references || '';
        item.message = parsedEmail.html || parsedEmail.text || item.raw;
        item.text = parsedEmail.text || '';
        item.attachments = parsedEmail.attachments?.map((a_item) => {
            const normalizedMime = normalizeMimeType(a_item.mimeType);
            const isSafeImage = SAFE_IMAGE_MIME.has(normalizedMime);
            const blob = new Blob(
                [a_item.content],
                { type: isSafeImage ? normalizedMime : 'application/octet-stream' }
            );
            const blob_url = URL.createObjectURL(blob)
            const cid = normalizeContentId(a_item.contentId);
            if (isSafeImage && cid.length > 0 && typeof item.message === 'string') {
                item.message = item.message.replaceAll(`cid:${cid}`, blob_url);
            }
            return {
                id: cid || Math.random().toString(36).substring(2, 15),
                filename: a_item.filename || cid || "",
                size: humanFileSize(a_item.content?.length || 0),
                url: blob_url,
                blob: blob
            }
        }) || [];
    } catch (error) {
        console.log('Error parsing email with PostalMime');
        console.error(error);
        item.subject = 'No Subject';
        item.message = item.raw;
    }
    return item;
}

export function getDownloadEmlUrl(raw) {
    if (
        typeof URL === 'undefined' ||
        typeof URL.createObjectURL !== 'function' ||
        typeof Blob === 'undefined'
    ) {
        return '';
    }
    return URL.createObjectURL(
        new Blob([raw], { type: 'text/plain' }
        ))
}

