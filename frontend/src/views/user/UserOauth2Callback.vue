<script setup>
import { useMessage } from 'naive-ui'
import { ref, onMounted } from 'vue';
import { useScopedI18n } from '@/i18n/app'
import { useRoute, useRouter } from 'vue-router';

import { useGlobalState } from '../../store'
import { api } from '../../api';
import { getRouterPathWithLang } from '../../utils'

const {
    userJwt, userOauth2SessionState, userOauth2SessionClientID
} = useGlobalState()

const message = useMessage();
const route = useRoute()
const router = useRouter()
const errorInfo = ref('')
const { locale, t } = useScopedI18n('views.user.UserOauth2Callback')

onMounted(async () => {
    try {
        const rawState = Array.isArray(route.query.state) ? route.query.state[0] : route.query.state;
        const state = typeof rawState === 'string' ? rawState : '';
        if (!state || !userOauth2SessionState.value || state !== userOauth2SessionState.value) {
            console.error('state not match');
            message.error(t('stateNotMatch'));
            return;
        }
        const rawCode = Array.isArray(route.query.code) ? route.query.code[0] : route.query.code;
        const code = typeof rawCode === 'string' ? rawCode : '';
        if (!code) {
            console.error('code not found');
            message.error(t('codeNotFound'));
            return;
        }
        // R3: worker 侧 callback 无条件要求 state（防 CSRF 换 code，fail-closed）。
        const res = await api.fetch(`/user_api/oauth2/callback`, {
            method: 'POST',
            body: JSON.stringify({
                code: code,
                clientID: userOauth2SessionClientID.value,
                state: state
            })
        });
        userJwt.value = res.jwt;
        await api.getUserSettings(message);
        await router.push(getRouterPathWithLang('/unified', locale.value));
    } catch (error) {
        console.error(error);
        message.error(error.message || 'error');
    } finally {
        userOauth2SessionState.value = '';
        userOauth2SessionClientID.value = '';
    }
});
</script>

<template>
    <n-card :bordered="false" embedded>
        <n-result status="info" :title="t('logging')" :description="errorInfo">
        </n-result>
    </n-card>
</template>
