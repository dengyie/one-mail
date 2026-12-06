import { Hono } from 'hono';

import settings from './settings';
import user from './user';
import bind_address from './bind_address';
import passkey from './passkey';
import oauth2 from './oauth2';
import user_mail_api from './user_mail_api';
import mail_accounts from './mail_accounts';
import mail_service_quota from './mail_service_quota';
import { validateMailAccountCreateTarget } from './mail_target_policy';
import i18n from '../i18n';

export const api = new Hono<HonoCustomType>();

// settings api
api.get('/user_api/open_settings', settings.openSettings);
api.get('/user_api/settings', settings.settings);

// mail api
api.get('/user_api/mails', user_mail_api.getMails);
api.delete('/user_api/mails/:id', user_mail_api.deleteMail);

// user api
api.post('/user_api/login', user.login);
api.post('/user_api/verify_code', user.verifyCode);
api.post('/user_api/register', user.register);
api.post('/user_api/change_password', user.changePassword);

// oauth2 api
api.get('/user_api/oauth2/login_url', oauth2.getOauth2LoginUrl);
api.post('/user_api/oauth2/callback', oauth2.oauth2Login);

// bind address api
api.get('/user_api/bind_address', bind_address.getBindedAddresses);
api.post('/user_api/bind_address', bind_address.bind);
api.get('/user_api/bind_address_jwt/:address_id', bind_address.getBindedAddressJwt);
api.post('/user_api/unbind_address', bind_address.unbind);
api.post('/user_api/transfer_address', bind_address.transferAddress);

// Mail Service quota/usage：客户端展示用，服务端实际操作仍各自强制执行配额。
api.get('/user_api/mail_service_quota', mail_service_quota.getMailServiceQuotaStatus);

// user external mail accounts（自助接入外部邮箱归集）
api.get('/user_api/mail_accounts', mail_accounts.list);
api.post('/user_api/mail_accounts', mail_accounts.create);
api.post('/user_api/mail_accounts/discover', mail_accounts.discover);
api.post('/user_api/mail_accounts/smart-connect', mail_accounts.smartConnect);
api.delete('/user_api/mail_accounts/:id', mail_accounts.remove);
api.post('/user_api/mail_accounts/:id/toggle', mail_accounts.toggle);
api.post('/user_api/mail_accounts/:id/aliases', mail_accounts.setAliases);
api.post('/user_api/mail_accounts/:id/test-connection', mail_accounts.testConnection);
api.post('/user_api/mail_accounts/:id/sync', mail_accounts.syncNow);

// passkey api
api.get('/user_api/passkey', passkey.getPassKeys);
api.post('/user_api/passkey/rename', passkey.renamePassKey);
api.delete('/user_api/passkey/:passkey_id', passkey.deletePassKey);
api.post('/user_api/passkey/register_request', passkey.registerRequest);
api.post('/user_api/passkey/register_response', passkey.registerResponse);
api.post('/user_api/passkey/authenticate_request', passkey.authenticateRequest);
api.post('/user_api/passkey/authenticate_response', passkey.authenticateResponse);
