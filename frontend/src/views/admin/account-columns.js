import { h } from 'vue'
import { NBadge, NButton, NMenu } from 'naive-ui'
import { MenuFilled } from '@vicons/material'

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/
const IPV6_RE = /^[0-9a-fA-F:]+$/

export function createAccountColumns({
  t,
  sortBy,
  sortOrder,
  enableAddressPassword,
  onViewMails,
  onViewSendBox,
  onShowCredential,
  onClearInbox,
  onClearSentItems,
  onResetPassword,
  onDeleteAccount,
}) {
  const sortState = (key) => (sortBy.value === key ? sortOrder.value : false)

  return [
    { type: 'selection' },
    { title: 'ID', key: 'id', sorter: true, sortOrder: sortState('id') },
    { title: t('name'), key: 'name', sorter: true, sortOrder: sortState('name') },
    { title: t('created_at'), key: 'created_at', sorter: true, sortOrder: sortState('created_at') },
    { title: t('updated_at'), key: 'updated_at', sorter: true, sortOrder: sortState('updated_at') },
    {
      title: t('source_meta'),
      key: 'source_meta',
      sorter: true,
      sortOrder: sortState('source_meta'),
      render(row) {
        const val = row.source_meta
        if (!val) return ''
        if (IPV4_RE.test(val) || (val.includes(':') && IPV6_RE.test(val) && !val.startsWith('tg:'))) {
          return h('a', { href: `https://ip.im/${val}`, target: '_blank', rel: 'noopener noreferrer' }, val)
        }
        return val
      },
    },
    {
      title: t('mail_count'),
      key: 'mail_count',
      sorter: true,
      sortOrder: sortState('mail_count'),
      render(row) {
        return h(
          NButton,
          { text: true, onClick: () => { if (row.mail_count > 0) onViewMails(row) } },
          {
            icon: () => h(NBadge, { value: row.mail_count, 'show-zero': true, max: 99, type: 'success' }),
            default: () => (row.mail_count > 0 ? t('viewMails') : ''),
          },
        )
      },
    },
    {
      title: t('send_count'),
      key: 'send_count',
      sorter: true,
      sortOrder: sortState('send_count'),
      render(row) {
        return h(
          NButton,
          { text: true, onClick: () => { if (row.send_count > 0) onViewSendBox(row, true) } },
          {
            icon: () => h(NBadge, { value: row.send_count, 'show-zero': true, max: 99, type: 'success' }),
            default: () => (row.send_count > 0 ? t('viewSendBox') : ''),
          },
        )
      },
    },
    {
      title: t('actions'),
      key: 'actions',
      render(row) {
        return h('div', [
          h(NMenu, {
            mode: 'horizontal',
            options: [
              {
                label: t('actions'),
                icon: () => h(MenuFilled),
                key: 'action',
                children: [
                  { label: () => h(NButton, { text: true, onClick: () => onShowCredential(row) }, { default: () => t('showCredential') }) },
                  { label: () => h(NButton, { text: true, onClick: () => onViewMails(row) }, { default: () => t('viewMails') }), show: row.mail_count > 0 },
                  { label: () => h(NButton, { text: true, onClick: () => onViewSendBox(row, false) }, { default: () => t('viewSendBox') }), show: row.send_count > 0 },
                  { label: () => h(NButton, { text: true, onClick: () => onClearInbox(row) }, { default: () => t('clearInbox') }), show: row.mail_count > 0 },
                  { label: () => h(NButton, { text: true, onClick: () => onClearSentItems(row) }, { default: () => t('clearSentItems') }), show: row.send_count > 0 },
                  { label: () => h(NButton, { text: true, onClick: () => onResetPassword(row) }, { default: () => t('resetPassword') }), show: enableAddressPassword.value },
                  { label: () => h(NButton, { text: true, onClick: () => onDeleteAccount(row) }, { default: () => t('delete') }) },
                ],
              },
            ],
          }),
        ])
      },
    },
  ]
}
