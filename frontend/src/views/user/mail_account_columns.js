import { h } from 'vue'
import { NButton, NPopconfirm, NTag } from 'naive-ui'
import StatusIndicator from '../../components/ai/StatusIndicator.vue'
import { getMailAccountSyncStatus } from './mail_account_status.js'

export function createMailAccountColumns({ t, isAdmin, statusLabel, toggle, toggleCanSend, openErrorDetails, remove, isActionPending }) {
    return [
        { title: t('label') || '标识名称', key: 'label', render(row) { return row.label || row.username } },
        { title: t('source') || '渠道类型', key: 'source', render(row) { return h(NTag, { type: 'info', size: 'small', round: true }, { default: () => row.source }) } },
        {
            title: t('protocol') || '协议',
            key: 'protocol',
            render(row) {
                const value = row.protocol === 'auto' ? (t('auto') || '自动') : row.protocol.toUpperCase()
                return h(NTag, { type: row.protocol === 'pop3' ? 'warning' : 'info', size: 'small', round: true }, { default: () => value })
            },
        },
        { title: t('username') || '账号', key: 'username' },
        {
            title: t('host') || '服务器',
            key: 'host',
            render(row) {
                const host = row.protocol === 'pop3' ? (row.pop3_host || row.host) : row.host
                const port = row.protocol === 'pop3' ? (row.pop3_port || row.port) : row.port
                return `${host}:${port}`
            },
        },
        {
            title: t('status') || '同步状态',
            key: 'sync_status',
            render(row) {
                return h(StatusIndicator, {
                    status: getMailAccountSyncStatus(row),
                    label: statusLabel(row),
                    showDot: true,
                })
            },
        },
        {
            title: t('enabled') || '自动同步',
            key: 'enabled',
            render(row) {
                return h(NButton, {
                    size: 'small',
                    type: row.enabled ? 'success' : 'default',
                    quaternary: true,
                    loading: isActionPending(row.id),
                    disabled: isActionPending(row.id),
                    onClick: () => toggle(row),
                }, { default: () => (row.enabled ? (t('enabled') || '暂停同步') : (t('disabled') || '恢复同步')) })
            },
        },
        ...(isAdmin ? [{
            title: t('canSend') || '允许发送',
            key: 'can_send',
            render(row) {
                return h(NButton, {
                    size: 'small',
                    type: row.can_send ? 'warning' : 'default',
                    quaternary: true,
                    loading: isActionPending(row.id),
                    disabled: isActionPending(row.id),
                    onClick: () => toggleCanSend(row),
                }, { default: () => (row.can_send ? (t('canSendOn') || '已开通') : (t('canSendOff') || '未开通')) })
            },
        }] : []),
        {
            title: t('lastSync') || '最近同步',
            key: 'last_sync_at',
            render(row) {
                return row.last_sync_at ? new Date(row.last_sync_at).toLocaleString() : (t('never') || '从未')
            },
        },
        {
            title: t('lastError') || '最近错误',
            key: 'last_error',
            render(row) {
                return row.last_error
                    ? h(NButton, { size: 'tiny', type: 'error', quaternary: true, onClick: () => openErrorDetails(row) },
                        { default: () => t('lastError') || '查看错误详情' })
                    : h('span', { class: 'text-slate-400' }, '—')
            },
        },
        {
            title: t('actions') || '操作',
            key: 'actions',
            render(row) {
                return h(NPopconfirm, { disabled: isActionPending(row.id), onPositiveClick: () => remove(row) }, {
                    trigger: () => h(NButton, { size: 'small', type: 'error', tertiary: true, class: 'rounded-lg', disabled: isActionPending(row.id), loading: isActionPending(row.id) },
                        { default: () => t('delete') || '删除' }),
                    default: () => t('deleteConfirm') || '确认移除该外部邮箱？',
                })
            },
        },
    ]
}
