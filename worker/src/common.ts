/**
 * Shared barrel re-exporting domain core utilities cleanly split across focused modules.
 */
export {
    sendWebhook,
    isValidWebhookHeaders,
    isValidWebhookMethod,
    isValidWebhookBody,
    WEBHOOK_TIMEOUT_MS,
} from './webhook/sender';
export {
    isSendMailEnabled,
    isSendMailBindingEnabled,
    isAnySendMailEnabled,
} from './core/send_mail_availability';
export {
    generateRandomName,
    getAddressCreationSettings,
    getAddressCreationSubdomainMatchStatus,
} from './core/address_naming';
export {
    updateAddressUpdatedAt,
    updateUserAddressesUpdatedAt,
    newAddress,
} from './core/address_service';
export {
    cleanup,
    deleteAddressWithData,
} from './core/cleanup_service';
export {
    handleListQuery,
    hideObjectFields,
    handleMailListQuery,
} from './core/list_query';
export { commonParseMail } from './core/mail_parser';
export {
    commonGetUserRole,
    getAddressPrefix,
    getAllowDomains,
} from './core/user_roles';
export {
    triggerWebhook,
    triggerAnotherWorker,
} from './email/integrations';
