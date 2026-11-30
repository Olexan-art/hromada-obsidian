# Installs Hromada Sync into an Obsidian vault on Windows: finds the vaults Obsidian knows, lets the user pick one or
# make a new test vault, closes Obsidian if it is open (it saves notes itself), puts the plugin in and turns it on, and
# - unless declined - installs BRAT set to keep Hromada Sync up to date from GitHub Releases (Obsidian's sanctioned
# way for plugins outside the catalogue; a plugin may not update itself). Then opens the vault in Obsidian.
# The plugin comes from a "hromada-sync" folder next to this script if there is one, else from the latest release.
# One line in PowerShell runs it from the internet (see the README). Parameters are for testing.
param(
  [string]$AppData = $env:APPDATA,
  [string]$Documents = [Environment]::GetFolderPath("MyDocuments"),
  [string]$Choice = "",
  [string]$Brat = "",
  [switch]$NoLaunch,
  [switch]$SkipObsidianCheck
)
$Repo = "Olexan-art/hromada-obsidian"
$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

function Say($text, $color = "Gray") { Write-Host $text -ForegroundColor $color }
function Stop-WithMessage($text) { Say ""; Say $text "Red"; exit 1 }

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
function Get-Release($repo, $files, $into) {
  New-Item -ItemType Directory -Force -Path $into | Out-Null
  foreach ($f in $files) {
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/latest/download/$f" -OutFile (Join-Path $into $f)
  }
}

$here = if ($MyInvocation.MyCommand.Path) { Split-Path -Parent $MyInvocation.MyCommand.Path } else { $env:TEMP }
$src = Join-Path $here "hromada-sync"
if (-not (Test-Path (Join-Path $src "main.js")) -or -not (Test-Path (Join-Path $src "manifest.json"))) {
  $src = Join-Path $env:TEMP ("hromada-sync-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  Say "Завантажую останню версію Hromada Sync з GitHub..."
  try { Get-Release $Repo @("main.js", "manifest.json", "styles.css") $src } catch { Stop-WithMessage "Не вдалося завантажити з GitHub: $($_.Exception.Message)" }
}
$version = (Get-Content (Join-Path $src "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version

Say ""
Say "Hromada Sync $version - встановлення" "Cyan"
Say ""

# the vaults Obsidian knows
$cfg = Join-Path $AppData "obsidian\obsidian.json"
if (-not (Test-Path $cfg)) {
  Stop-WithMessage "Obsidian ще не встановлено або жодного разу не відкривали. Встановіть його з https://obsidian.md, відкрийте один раз і запустіть цей файл знову."
}
$json = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json
$vaults = @()
if ($json.vaults) {
  foreach ($p in $json.vaults.PSObject.Properties) {
    if ($p.Value.path -and (Test-Path $p.Value.path)) {
      $vaults += [pscustomobject]@{ Id = $p.Name; Path = $p.Value.path; Name = (Split-Path $p.Value.path -Leaf) }
    }
  }
}

Say "Куди встановити?"
$i = 0
foreach ($v in $vaults) { $i++; Say ("  [{0}] {1}   ({2})" -f $i, $v.Name, $v.Path) "White" }
$newIndex = $i + 1
Say ("  [{0}] Створити нове тестове сховище «Hromada test» у Документах  (радимо для першої перевірки)" -f $newIndex) "White"
Say ""
$answer = if ($Choice) { $Choice } else { Read-Host "Номер" }
$n = 0
if (-not [int]::TryParse($answer, [ref]$n) -or $n -lt 1 -or $n -gt $newIndex) { Stop-WithMessage "Немає такого номера. Запустіть ще раз." }

# Obsidian must be closed while its files are changed
if (-not $SkipObsidianCheck) {
  $running = Get-Process -Name "Obsidian" -ErrorAction SilentlyContinue
  if ($running) {
    Say ""
    $yes = Read-Host "Obsidian зараз відкритий. Закрити його? Нотатки він зберігає сам, нічого не загубиться. (Т/н)"
    if ($yes -and $yes.Trim().ToLower() -notin @("т", "t", "y", "так", "yes", "")) { Stop-WithMessage "Закрийте Obsidian і запустіть цей файл знову." }
    $running | ForEach-Object { [void]$_.CloseMainWindow() }
    for ($k = 0; $k -lt 20 -and (Get-Process -Name "Obsidian" -ErrorAction SilentlyContinue); $k++) { Start-Sleep -Milliseconds 500 }
    Get-Process -Name "Obsidian" -ErrorAction SilentlyContinue | Stop-Process -Force
  }
}

if ($n -eq $newIndex) {
  # a new, empty test vault, registered so Obsidian can open it
  $base = Join-Path $Documents "Hromada test"
  $path = $base
  $k = 2
  while ((Test-Path $path) -and (Get-ChildItem $path -Force | Measure-Object).Count -gt 0) { $path = "$base $k"; $k++ }
  New-Item -ItemType Directory -Force -Path $path | Out-Null
  Set-Content -Path (Join-Path $path "Ласкаво просимо.md") -Encoding UTF8 -Value "# Тестове сховище Hromada Sync`n`nЦю нотатку створив установник. Змініть її - і подивіться, як зміна з'явиться на іншому комп'ютері."
  Copy-Item $cfg "$cfg.bak" -Force
  $id = -join ((1..16) | ForEach-Object { "{0:x}" -f (Get-Random -Maximum 16) })
  if (-not $json.vaults) { $json | Add-Member -NotePropertyName vaults -NotePropertyValue ([pscustomobject]@{}) }
  $json.vaults | Add-Member -NotePropertyName $id -NotePropertyValue ([pscustomobject]@{ path = $path; ts = [long]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) })
  [IO.File]::WriteAllText($cfg, ($json | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
  $vault = [pscustomobject]@{ Id = $id; Path = $path; Name = (Split-Path $path -Leaf) }
  Say ""
  Say "Створено сховище: $path" "Green"
} else {
  $vault = $vaults[$n - 1]
}

# the plugin into the vault, turned on
$plugins = Join-Path $vault.Path ".obsidian\plugins\hromada-sync"
New-Item -ItemType Directory -Force -Path $plugins | Out-Null
Copy-Item (Join-Path $src "main.js") $plugins -Force
Copy-Item (Join-Path $src "manifest.json") $plugins -Force
if (Test-Path (Join-Path $src "styles.css")) { Copy-Item (Join-Path $src "styles.css") $plugins -Force }
$list = Join-Path $vault.Path ".obsidian\community-plugins.json"
$enabled = @()
if (Test-Path $list) {
  try { $enabled = @(Get-Content $list -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { $enabled = @() }
}
if ($enabled -notcontains "hromada-sync") { $enabled += "hromada-sync" }

# BRAT: keeps Hromada Sync up to date from GitHub Releases each time Obsidian starts
Say ""
$bratAnswer = if ($Brat) { $Brat } else { Read-Host "Оновлювати Hromada Sync автоматично (через плагін BRAT)? Радимо. (Т/н)" }
if (-not $bratAnswer -or $bratAnswer.Trim().ToLower() -in @("т", "t", "y", "так", "yes")) {
  $bdir = Join-Path $vault.Path ".obsidian\plugins\obsidian42-brat"
  if (-not (Test-Path (Join-Path $bdir "main.js"))) {
    Say "Завантажую BRAT..."
    try { Get-Release "TfTHacker/obsidian42-brat" @("main.js", "manifest.json", "styles.css") $bdir } catch { Stop-WithMessage "Не вдалося завантажити BRAT: $($_.Exception.Message)" }
  }
  $bdata = Join-Path $bdir "data.json"
  $settings = if (Test-Path $bdata) { Get-Content $bdata -Raw -Encoding UTF8 | ConvertFrom-Json } else { [pscustomobject]@{} }
  $plist = @(); if ($settings.pluginList) { $plist = @($settings.pluginList) }
  if ($plist -notcontains $Repo) { $plist += $Repo }
  $frozen = @(); if ($settings.pluginSubListFrozenVersion) { $frozen = @($settings.pluginSubListFrozenVersion) }
  if (-not ($frozen | Where-Object { $_.repo -eq $Repo })) { $frozen += [pscustomobject]@{ repo = $Repo; version = "latest" } }
  $settings | Add-Member -Force -NotePropertyName pluginList -NotePropertyValue $plist
  $settings | Add-Member -Force -NotePropertyName pluginSubListFrozenVersion -NotePropertyValue $frozen
  $settings | Add-Member -Force -NotePropertyName updateAtStartup -NotePropertyValue $true
  $json2 = $settings | ConvertTo-Json -Depth 10
  # one plugin in the list is still a list in JSON
  if ($plist.Count -eq 1) { $json2 = $json2 -replace '"pluginList":\s*"([^"]*)"', '"pluginList": ["$1"]' }
  if ($frozen.Count -eq 1) { $json2 = $json2 -replace '"pluginSubListFrozenVersion":\s*(\{[^}]*\})', '"pluginSubListFrozenVersion": [$1]' }
  [IO.File]::WriteAllText($bdata, $json2, (New-Object Text.UTF8Encoding $false))
  if ($enabled -notcontains "obsidian42-brat") { $enabled += "obsidian42-brat" }
  Say "BRAT встановлено: оновлення Hromada Sync приходитимуть самі під час запуску Obsidian." "Green"
}
$text = "[" + (($enabled | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ",") + "]"
[IO.File]::WriteAllText($list, $text, (New-Object Text.UTF8Encoding $false))

Say "Плагін встановлено в: $plugins" "Green"
Say ""
Say "Далі в Obsidian:" "Cyan"
Say "  1. Якщо Obsidian спитає «Довіряти автору й увімкнути плагіни?» - натисніть «Довіряти»."
Say "     (Якщо не спитав і вікно Hromada Sync не з'явилось: Налаштування -> Сторонні плагіни -> Увімкнути.)"
Say "  2. З'явиться вікно Hromada Sync: на першому комп'ютері - «Почати синхронізацію»,"
Say "     на другому - вставте код і «Підключити за кодом»."
Say "  3. Якщо Windows спитає про доступ Obsidian до мережі - дозвольте (приватні мережі)."
Say ""
if (-not $NoLaunch) {
  Start-Process ("obsidian://open?vault=" + [uri]::EscapeDataString($vault.Id))
}
