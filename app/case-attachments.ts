import type { SupabaseClient } from '@supabase/supabase-js'

export function mountCaseAttachments(root: HTMLElement, client: SupabaseClient, kind: 'inquiry' | 'appeal',
  caseId: string, signal: AbortSignal, editable: boolean) {
  if (!import.meta.env.DEV) return
  const form = document.createElement('form')
  form.innerHTML = '<label>画像添付（JPEG・PNG、2 MBまで）<input type="file" accept="image/jpeg,image/png"></label>'+
    '<button type="submit" disabled>添付を送信</button><button type="reset">選択を解除</button>'
  const field = form.querySelector('input')!
  const upload = form.querySelector<HTMLButtonElement>('button[type=submit]')!
  const preview = document.createElement('img')
  preview.alt = '添付画像プレビュー'
  preview.hidden = true
  preview.style.maxWidth = '12rem'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const files = document.createElement('div')
  let objectUrl: string | undefined
  let operation: string | undefined
  const show = (blob?: Blob) => {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = blob ? URL.createObjectURL(blob) : undefined
    if (objectUrl) preview.src = objectUrl
    else preview.removeAttribute('src')
    preview.hidden = !objectUrl
  }
  signal.addEventListener('abort', () => show(), { once: true })
  const note = (value: string) => { if (!signal.aborted && root.isConnected) status.textContent = value }
  const request = async (action: string, params: Record<string, string>, body: BodyInit, mime: string) => {
    const {data: {session}} = await client.auth.getSession()
    if (!session) throw new Error('session required')
    const response = await fetch('/api/verification/'+action+'?'+new URLSearchParams(params), {
      method: 'POST', body, signal, cache: 'no-store',
      headers: {Authorization: 'Bearer '+session.access_token, 'Content-Type': mime},
    })
    if (!response.ok) throw new Error('attachment unavailable')
    return response
  }
  const reload = async () => {
    const reply = await client.rpc('list_my_safety_attachments', {p_kind: kind, p_case: caseId}).abortSignal(signal)
    if (reply.error) throw reply.error
    if (signal.aborted || !root.isConnected) return
    files.replaceChildren()
    for (const [index, item] of (reply.data as {id: string}[]).entries()) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = '添付画像 '+(index+1)+' を表示'
      button.onclick = () => {
        void request('attachment-read', {id: item.id}, '{}', 'application/json')
          .then(response => response.blob()).then(blob => {
            if (!signal.aborted && root.isConnected) show(blob)
          }).catch(() => note('添付を取得できませんでした。'))
      }
      files.append(button)
    }
  }
  form.onreset = () => { show(); operation = undefined; upload.disabled = true }
  field.onchange = () => {
    const file = field.files?.[0]
    show(); upload.disabled = true; operation = undefined
    if (!file) return
    if (!['image/jpeg','image/png'].includes(file.type)) { note('対応形式はJPEGとPNGです。'); return }
    if (file.size > 2*1024*1024) { note('添付できる画像は2 MBまでです。'); return }
    operation = crypto.randomUUID(); show(file); upload.disabled = false; note('')
  }
  form.onsubmit = event => {
    event.stopPropagation()
    event.preventDefault()
    const file = field.files?.[0]
    if (!file || !operation || upload.disabled || !window.confirm('この画像を添付しますか？')) return
    upload.disabled = true; field.disabled = true; note('添付をアップロードしています。')
    void request('attachment-upload', {kind, case: caseId, operation}, file, file.type).then(async () => {
      form.reset()
      await reload()
      note('添付を送信しました。')
    }).catch(() => {
      upload.disabled = false
      note('送信できませんでした。同じ画像で再試行できます。')
    }).finally(() => { field.disabled = false })
  }
  if (editable) root.append(form)
  root.append(status, preview, files)
  void reload().catch(() => note('添付一覧を取得できませんでした。'))
}
