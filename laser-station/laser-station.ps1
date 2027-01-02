# Laser program: gives the laser software (EZCAD) the next serial number for every product.
#
#   Warranty Portal  ->  this program  ->  EZCAD (TCP/IP text)  ->  laser
#
# When the operator starts the laser (F2), EZCAD asks this program for each text of the design:
# "URL" for the QR code and "SERIAL" for the plain text. Both answers are one serial number. When the
# same command comes a second time, it is the next product, so the next serial number is fetched.
#
# Needs only Windows (PowerShell 5.1). Start it with start.cmd; station.json comes with the download.
# state.json remembers the number in use, so a restart or a lost connection never skips or repeats one.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$settings = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'station.json') | ConvertFrom-Json
$stateFile = Join-Path $PSScriptRoot 'state.json'
# job: the set the operator confirmed; request/serial/url: number in use; asked: commands already answered with it
$state = [ordered]@{ job = ''; request = ''; serial = ''; url = ''; asked = @() }
if (Test-Path -LiteralPath $stateFile) {
  $saved = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
  foreach ($key in @($state.Keys)) { if ($null -ne $saved.$key) { $state[$key] = $saved.$key } }
  $state.asked = @($state.asked)
}
$job = $null          # the set the portal has for this laser PC now
$shownError = ''

function Save-State { $state | ConvertTo-Json -Compress | Set-Content -LiteralPath $stateFile -Encoding UTF8 }

function Write-Line($text, $color = 'Gray') { Write-Host ("{0:HH:mm:ss}  {1}" -f (Get-Date), $text) -ForegroundColor $color }

function Send-Beep($tone) { try { [Console]::Beep($tone, 400) } catch { } } # some PCs have no sound

function Write-Problem($text) {
  Write-Line $text 'Red'
  Send-Beep 400
}

function Invoke-Portal($method, $path, $body, $seconds) {
  $request = @{ Uri = "$($settings.api)$path"; Method = $method; Headers = @{ 'X-Laser-Station' = $settings.code }; TimeoutSec = $seconds; UseBasicParsing = $true }
  if ($body) {
    $request.Body = $body | ConvertTo-Json -Compress
    $request.ContentType = 'application/json'
  }
  (Invoke-RestMethod @request).data
}

# The portal's own message when it sent one, otherwise the connection error
function Get-Reason($failure) {
  $message = $null
  if ($failure.ErrorDetails.Message) { try { $message = ($failure.ErrorDetails.Message | ConvertFrom-Json).message } catch { $message = $null } }
  if ($message) { $message } else { "No connection to the portal ($($failure.Exception.Message))" }
}

function Show-Job {
  if (-not $job) {
    Write-Line 'No set at this laser. Send one in Warranty Portal > Create & print IDs > Laser.' 'Yellow'
  } elseif ($state.job -ne $job.id) {
    Write-Host ''
    Write-Line "NEW SET: $($job.name) ($($job.brand)), $($job.marked) of $($job.total) marked" 'Cyan'
    Write-Line 'Open the EZCAD file of this product, then press ENTER in this window.' 'Yellow'
    Send-Beep 900
  } elseif ($job.left -eq 0) {
    Write-Line "Finished: $($job.name) ($($job.brand)), $($job.marked) of $($job.total) marked. Send the next set in the portal." 'Green'
  } else {
    Write-Line "Ready: $($job.name) ($($job.brand)), $($job.marked) of $($job.total) marked" 'Green'
  }
}

# Looks which set the portal has for this laser PC; also keeps the server awake between products
function Update-Job {
  $before = if ($job) { $job.id } else { '' }
  try {
    $script:job = Invoke-Portal 'GET' '/job' $null 20
    $now = if ($job) { $job.id } else { '' }
    if ($now -ne $before -or $shownError) { $script:shownError = ''; Show-Job }
  } catch {
    $reason = Get-Reason $_
    if ($reason -ne $shownError) { $script:shownError = $reason; Write-Problem $reason }
  }
}

function Confirm-Job {
  if (-not $job -or $state.job -eq $job.id) { return }
  $state.job = $job.id
  $state.request = ''; $state.serial = ''; $state.url = ''; $state.asked = @()
  Save-State
  Show-Job
}

# Fetches the next number. The request id is saved first: after a lost answer the same number comes back.
function Get-NextNumber {
  if ($state.serial -or -not $state.request) { $state.request = [guid]::NewGuid().ToString() }
  $state.serial = ''; $state.url = ''; $state.asked = @()
  Save-State
  $next = Invoke-Portal 'POST' '/next' @{ job = $state.job; request = $state.request } 60
  $state.serial = $next.serial; $state.url = $next.url
  $script:job = $next.job
  Save-State
  Write-Line "$($state.serial)  to the laser  ($($job.marked) of $($job.total))" 'White'
  if ($job.left -eq 0) { Show-Job }
}

# Text for one EZCAD command, or $null when there is nothing to mark
function Get-Answer($command) {
  if (-not $job) { Update-Job }
  if (-not $job) { Write-Problem 'Nothing to mark: no set at this laser.'; return $null }
  if ($state.job -ne $job.id) { Write-Problem 'New set: open its EZCAD file, then press ENTER in this window.'; return $null }
  if (-not $state.serial -or $state.asked -contains $command) {
    try { Get-NextNumber } catch { Write-Problem (Get-Reason $_); Update-Job; return $null }
  }
  $state.asked += $command
  Save-State
  if ($command -like 'URL*') { $state.url } else { $state.serial }
}

# Reads one command from EZCAD and answers it in the same text form (ASCII or Unicode)
function Receive-Command($client) {
  $stream = $client.GetStream()
  $buffer = New-Object byte[] 1024
  $count = $stream.Read($buffer, 0, $buffer.Length)
  $unicode = $count -ge 2 -and ($buffer[1] -eq 0 -or ($buffer[0] -eq 0xFF -and $buffer[1] -eq 0xFE))
  $encoding = if ($unicode) { [Text.Encoding]::Unicode } else { [Text.Encoding]::ASCII }
  $command = ($encoding.GetString($buffer, 0, $count) -replace '[^A-Za-z0-9]', '').ToUpper()
  if ($command -notmatch '^(URL|SERIAL)\d*$') {
    Write-Problem "EZCAD sent the command `"$command`". Use URL for the QR code and SERIAL for the text."
    return $false
  }
  $answer = Get-Answer $command
  if (-not $answer) { return $false }
  $bytes = $encoding.GetBytes($answer)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
  $true
}

$Host.UI.RawUI.WindowTitle = "Laser: $($settings.name)"
Write-Host "Laser program of `"$($settings.name)`"" -ForegroundColor Cyan
Write-Host 'ENTER = start a new set     R = same number again on the next product     Ctrl+C = close'
Write-Host ''

# Only programs on this PC can connect, so nothing is open to the network
$listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, [int]$settings.port)
try { $listener.Start() } catch { Write-Problem "Port $($settings.port) is in use. Is the laser program already open in another window?"; exit 1 }

Update-Job
if (-not $job -and -not $shownError) { Show-Job }
$keys = -not [Console]::IsInputRedirected
$clients = New-Object Collections.ArrayList
$lastLook = Get-Date
try {
  while ($true) {
    if ($listener.Pending()) { [void]$clients.Add($listener.AcceptTcpClient()) }
    foreach ($client in @($clients)) {
      $open = $true
      try {
        if ($client.Available -gt 0) { $open = Receive-Command $client }
        # Readable without data: EZCAD closed the connection
        elseif ($client.Client.Poll(0, [Net.Sockets.SelectMode]::SelectRead) -and $client.Available -eq 0) { $open = $false }
      } catch { Write-Problem $_.Exception.Message; $open = $false }
      # Nothing to mark: closing without an answer, so EZCAD never engraves an error text on a product
      if (-not $open) { $client.Close(); $clients.Remove($client) }
    }
    if ($keys -and [Console]::KeyAvailable) {
      switch ([Console]::ReadKey($true).Key) {
        'Enter' { Confirm-Job }
        'R' {
          if ($state.serial) {
            $state.asked = @()
            Save-State
            Write-Line "$($state.serial) goes on the next product again. Throw the spoiled one away." 'Yellow'
          }
        }
      }
    }
    if (((Get-Date) - $lastLook).TotalSeconds -ge 10) { Update-Job; $lastLook = Get-Date }
    Start-Sleep -Milliseconds 25
  }
} finally { $listener.Stop() }
