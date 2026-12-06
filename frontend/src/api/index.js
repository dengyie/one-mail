import { registerLocaleGetter, registerLoginRedirect } from './http';
import { apiFetch } from './clients';
import { uploadOutboundAttachment, deleteOutboundAttachment } from './attachments';
import { createSettingsApi } from './settings';
import { createUnifiedApi } from './unified';
import { normalizeMailAccountBody, userMailAccounts } from './mail_accounts';
import { adminDeleteAddress, adminShowAddressCredential, createAdminApi } from './admin';

export {
    normalizeMailAccountBody,
    uploadOutboundAttachment,
    deleteOutboundAttachment,
    registerLocaleGetter,
    registerLoginRedirect,
};

export const api = {
    fetch: apiFetch,
    uploadOutboundAttachment,
    deleteOutboundAttachment,
    adminShowAddressCredential,
    adminDeleteAddress,
    unified: createUnifiedApi(),
    admin: createAdminApi(),
    userMailAccounts,
};

Object.assign(api, createSettingsApi(api));
