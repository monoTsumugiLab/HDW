# ==============================================================================
# Harmony Director HD-W3 (Beta) ローカル検証用 HTTP サーバー (PowerShell 5.1)
# マイク入力 (getUserMedia) はセキュアコンテキスト (localhost / https) が必須のため、
# file:/// 直開きではなく http://localhost:8765/ でテストする際に使用します。
# ==============================================================================

param(
  [int]$Port = 8765,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Prefix = "http://localhost:$Port/"

$MimeTypes = @{
  '.html' = 'text/html; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.png'  = 'image/png'
  '.jpg'  = 'image/jpeg'
  '.svg'  = 'image/svg+xml'
  '.ico'  = 'image/x-icon'
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add($Prefix)

try {
  $Listener.Start()
} catch {
  Write-Host "[エラー] ポート $Port の待ち受けを開始できませんでした。" -ForegroundColor Red
  Write-Host "別のプログラムが $Port を使用している場合は、 -Port 8766 のように別ポートを指定してください。"
  Write-Host $_.Exception.Message
  exit 1
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host " Harmony Director HD-W3 (Beta) ローカルサーバーを起動しました" -ForegroundColor Green
Write-Host " URL : $Prefix"
Write-Host " 終了: Ctrl + C"
Write-Host "============================================================" -ForegroundColor Cyan

# 既定ブラウザで開く（失敗してもサーバーは継続）
if (-not $NoBrowser) {
  try {
    Start-Process $Prefix | Out-Null
  } catch {
    # 無視
  }
}

try {
  while ($Listener.IsListening) {
    $Context = $Listener.GetContext()
    $Request = $Context.Request
    $Response = $Context.Response

    try {
      $RelPath = $Request.Url.AbsolutePath.TrimStart('/')
      if ([string]::IsNullOrWhiteSpace($RelPath)) {
        $RelPath = 'index.html'
      }
      $RelPath = [System.Uri]::UnescapeDataString($RelPath).Replace('/', [System.IO.Path]::DirectorySeparatorChar)
      $FullPath = [System.IO.Path]::GetFullPath((Join-Path $RootDir $RelPath))

      # パストラバーサル防止：V3フォルダ外へのアクセスを拒否
      $NormalizedRoot = [System.IO.Path]::GetFullPath($RootDir)
      if (-not $FullPath.StartsWith($NormalizedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        $Response.StatusCode = 403
        $Bytes = [System.Text.Encoding]::UTF8.GetBytes('403 Forbidden')
        $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
        continue
      }

      if (Test-Path -LiteralPath $FullPath -PathType Leaf) {
        $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
        $ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { 'application/octet-stream' }
        $Bytes = [System.IO.File]::ReadAllBytes($FullPath)
        $Response.StatusCode = 200
        $Response.ContentType = $ContentType
        $Response.ContentLength64 = $Bytes.Length
        $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
      } else {
        $Response.StatusCode = 404
        $Bytes = [System.Text.Encoding]::UTF8.GetBytes('404 Not Found')
        $Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
      }
    } finally {
      $Response.OutputStream.Close()
    }
  }
} finally {
  if ($Listener.IsListening) {
    $Listener.Stop()
  }
  $Listener.Close()
}
