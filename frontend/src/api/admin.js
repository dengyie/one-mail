import { safeHeaderValue } from '../utils/headers';
import { apiFetch, siteClient } from './clients';

export const adminShowAddressCredential = async (id) => {
    const { jwt: addressCredential } = await apiFetch(`/admin/show_password/${id}`);
    return addressCredential;
};

export const adminDeleteAddress = async (id) => {
    await apiFetch(`/admin/delete_address/${id}`, {
        method: 'DELETE',
    });
};

export const createAdminApi = () => ({
    createUnifiedKey: (body, adminPassword, options = {}) => siteClient.post('/admin/unified/keys', {
        signal: options.signal,
        body,
        headers: adminPassword === undefined ? undefined : { 'x-admin-auth': safeHeaderValue(adminPassword) },
    }),
});
