// Puts a secret on the clipboard from the worker, so it never passes through the panel.
import { spawn } from 'node:child_process'
import * as os from 'node:os'

// Windows keeps a clipboard history and can sync it; these two formats keep the secret out of both.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding $false))
$data = New-Object System.Windows.Forms.DataObject
$data.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $reader.ReadToEnd())
foreach ($format in 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard') {
  $data.SetData($format, (New-Object System.IO.MemoryStream (, [byte[]](0, 0, 0, 0))))
}
[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
`

function commands(): [program: string, args: string[]][] {
  if (os.platform() === 'win32') {
    const script = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')
    return [['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', script]]]
  }
  if (os.platform() === 'darwin') return [['pbcopy', []]]
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']]
  ]
}

export async function copyToClipboard(text: string): Promise<void> {
  for (const [program, args] of commands()) {
    const worked = await new Promise<boolean>((resolve) => {
      const child = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
      child.stdin?.on('error', () => {})
      child.stdin?.write(text)
      child.stdin?.end()
    })
    if (worked) return
  }
  throw new Error('The clipboard could not be reached')
}
