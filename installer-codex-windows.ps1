param([switch]$Verifier)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'Claude-Data\claude_pzs8sxrjxfjjc\claude-code'
$exe = Get-ChildItem -LiteralPath $root -Recurse -Filter claude.exe -File |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
if (!$exe) { throw 'Claude Code Desktop introuvable.' }
function Invoke-ClaudePlugin {
    $out = & $exe plugin @args
    if ($LASTEXITCODE -ne 0) { throw "Echec de claude plugin $args $out" }
    $out
}
$url = 'https://github.com/corintheg/codex-in-claude.git'
$name = 'corintheg-plugins'
$id = "codex@$name"
Push-Location $HOME
try {
    Write-Host "Claude Code : $exe"
    $markets = Invoke-ClaudePlugin marketplace list --json | ConvertFrom-Json
    $existing = $markets | Where-Object { $_.name -eq $name }
    if ($existing -and (($existing | ConvertTo-Json -Depth 10) -notmatch 'corintheg/codex-in-claude(\.git)?"')) {
        throw 'Marketplace du meme nom deja presente. Verifie sa source avec claude plugin marketplace list.'
    }
    $plugin = Invoke-ClaudePlugin list --json | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.id -eq $id }
    if ($Verifier) {
        Write-Host "Marketplace presente : $([bool]$existing) / Plugin installe : $([bool]$plugin)"
        return
    }
    if (!$existing) { Invoke-ClaudePlugin marketplace add $url --scope user }
    if (!$plugin) { Invoke-ClaudePlugin install $id --scope user }
    else {
        Invoke-ClaudePlugin marketplace update $name
        Invoke-ClaudePlugin update $id
        if (!$plugin.enabled) { Invoke-ClaudePlugin enable $id --scope user }
    }
    $active = Invoke-ClaudePlugin list --json | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.id -eq $id -and $_.enabled }
    if (!$active) { throw 'Activation non confirmee. Verifie la liste des plugins.' }
    Write-Host "$id version $($active.version) actif."
    Write-Host 'Dans Claude Code : /plugin > Marketplaces > corintheg-plugins > Auto-update.'
    Write-Host 'Relance Claude Desktop et teste @debug dans une nouvelle session locale.'
} finally { Pop-Location }
