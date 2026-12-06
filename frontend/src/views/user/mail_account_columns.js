import { h } from 'vue'
import { NButton, NTag, NPopconfirm } from 'naive-ui'

export function buildBaseMailAccountColumns({ t, isAdmin, onToggle, onToggleCanSend, onRemove }) {
  return [
    { title: t('label') || '标识名称', key: 'label', render: (r) => r.label || r.username },
    { title: t('source') || '渠道类型', key: 'source', render: (r) => h(NTag, { type: 'info', size: 'small', round: true }, { default: () => r.source }) },
    { title: t('protocol') || '协议', key: 'protocol', render: (r) => h(NTag, { type: r.protocol === 'pop3' ? 'warning' : 'info', size: 'small', round: true }, { default: () => r.protocol === 'auto' ? (t('auto') || '自动') : r.protocol.toUpperCase() }) },
    { title: t('username') || '账号', key: 'username' },
    { title: t('host') || '服务器', key: 'host', render: (r) => `${r.protocol === 'pop3' ? (r.pop3_host || r.host) : r.host}:${r.protocol === 'pop3' ? (r.pop3_port || r.port) : r.port}` },
    {
      title: t('status') || '自动同步',
      key: 'enabled',
      render: (row) => h(NButton, { size: 'small', type: row.enabled ? 'success' : 'default', quaternary: true, onClick: () => onToggle(row) }, { default: () => (row.enabled ? (t('enabled') || '同步中') : (t('disabled') || '已暂停')) }),
    },
    ...(isAdmin.value ? [{
      title: t('canSend') || '允许发送',
      key: 'can_send',
      render: (row) => h(NButton, { size: 'small', type: row.can_send ? 'warning' : 'default', quaternary: true, onClick: () => onToggleCanSend(row) }, { default: () => (row.can_send ? (t('canSendOn') || '已开通') : (t('canSendOff') || '未开通')) }),
    }] : []),
  ]
}

export function buildRemoveMailAccountColumn({ t, onRemove }) {
  return {
    title: t('actions') || '操作',
    key: 'actions',
    render: (row) => h(NPopconfirm, { onPositiveClick: () => onRemove(row) }, {
      trigger: () => h(NButton, { size: 'small', type: 'error', tertiary: true, class: 'rounded-lg' }, { default: () => t('delete') || '删除' }),
      default: () => t('deleteConfirm') || '确认移除该外部邮箱？',
    }),
  }
}
