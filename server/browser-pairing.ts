import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { BoardError } from './store.ts'

// 只在服务所在的 Windows 桌面确认；网页不能代替用户允许，也不会取得启动配对码。
export async function confirmBrowserPairing(origin: string, code: string, signal: AbortSignal): Promise<boolean> {
  if (process.platform !== 'win32') throw new BoardError(503, 'pairing_desktop', '本机确认仅支持 Windows 桌面，请改用完整配对地址。')
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin) || !/^\d{6}$/.test(code)) throw new BoardError(400, 'pairing_input', '配对确认参数无效。')
  const script = `
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive) { throw 'No interactive desktop' }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Kanban 浏览器配对'
$form.ClientSize = New-Object System.Drawing.Size(460, 260)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.AutoScaleMode = 'Dpi'
$label = New-Object System.Windows.Forms.Label
$label.Location = New-Object System.Drawing.Point(24, 20)
$label.Size = New-Object System.Drawing.Size(412, 88)
$label.Text = "浏览器请求管理本机 Kanban 看板。\r\n来源：${origin}\r\n仅当你刚刚点击了网页配对按钮，且验证码一致时允许。"
$form.Controls.Add($label)
$verification = New-Object System.Windows.Forms.Label
$verification.Location = New-Object System.Drawing.Point(24, 112)
$verification.Size = New-Object System.Drawing.Size(412, 46)
$verification.Font = New-Object System.Drawing.Font('Segoe UI', 22)
$verification.Text = '${code}'
$form.Controls.Add($verification)
$notice = New-Object System.Windows.Forms.Label
$notice.Location = New-Object System.Drawing.Point(24, 162)
$notice.Size = New-Object System.Drawing.Size(412, 36)
$notice.Text = '允许后将记住该浏览器，可在网页中撤销。60 秒后自动取消。'
$form.Controls.Add($notice)
$allow = New-Object System.Windows.Forms.Button
$allow.Text = '允许并记住此浏览器'
$allow.Location = New-Object System.Drawing.Point(138, 208)
$allow.Size = New-Object System.Drawing.Size(184, 32)
$allow.DialogResult = 'Yes'
$allow.TabIndex = 1
$form.Controls.Add($allow)
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '取消'
$cancel.Location = New-Object System.Drawing.Point(334, 208)
$cancel.Size = New-Object System.Drawing.Size(100, 32)
$cancel.DialogResult = 'Cancel'
$cancel.TabIndex = 0
$form.Controls.Add($cancel)
$form.AcceptButton = $cancel
$form.CancelButton = $cancel
$form.ActiveControl = $cancel
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 60000
$timer.Add_Tick({ $form.DialogResult = 'Cancel'; $form.Close() })
try {
  $timer.Start()
  if ($form.ShowDialog() -eq 'Yes') { [Console]::Out.Write('approved') }
  else { [Console]::Out.Write('cancelled') }
} finally { $timer.Dispose(); $form.Dispose() }
`
  return new Promise((resolve, reject) => {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    execFile(powershell, ['-NoLogo', '-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      shell: false, windowsHide: true, timeout: 65_000, maxBuffer: 4000, signal,
    }, (error, stdout) => {
      if (error) { reject(new BoardError(503, 'pairing_desktop', '未能完成本机确认。请检查 Windows 确认窗口；服务须在已登录的桌面运行，也可改用完整配对地址。')); return }
      resolve(stdout.trim() === 'approved')
    })
  })
}
