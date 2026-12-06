export function revokeBlobUrl(url) {
  if (
    typeof url === 'string' &&
    url.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(url)
  }
}

export async function buildSelectedMailsZip(selectedMails) {
  const JSZipModlue = await import('jszip')
  const JSZip = JSZipModlue.default
  const zip = new JSZip()
  for (const mail of selectedMails) {
    zip.file(`${mail.id}.eml`, mail.raw)
  }
  const zipBlob = await zip.generateAsync({ type: 'blob' })
  return {
    url: URL.createObjectURL(zipBlob),
    filename: `mails-${new Date().toISOString().replace(/:/g, '-')}.zip`,
  }
}
