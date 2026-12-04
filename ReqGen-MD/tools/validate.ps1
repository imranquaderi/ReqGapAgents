# Validates a project's output files against schemas/ (PowerShell 7.4+, no other dependencies).
# Usage: pwsh -NoProfile -File tools/validate.ps1 <project> [spec|explore|nfr|app|all] [run-folder-name]
# Exit code 0 = all valid, 1 = invalid records (listed), 2 = bad arguments.
param(
    [Parameter(Mandatory)] [string] $Project,
    [ValidateSet('spec', 'explore', 'nfr', 'app', 'all')] [string] $Part = 'all',
    [string] $Run
)

$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root "output/$Project"
if ($Part -ne 'app' -and -not (Test-Path $out)) { Write-Output "No output folder: output/$Project"; exit 2 }

$schemas = @{}
function Get-Schema([string] $name) {
    if (-not $schemas.ContainsKey($name)) {
        $schemas[$name] = Get-Content (Join-Path $root "schemas/$name.schema.json") -Raw
    }
    $schemas[$name]
}

$script:checked = 0
$script:bad = [System.Collections.Generic.List[string]]::new()

function Test-Record([string] $json, [string] $schema, [string] $where) {
    $script:checked++
    $errors = $null
    $ok = Test-Json -Json $json -Schema (Get-Schema $schema) -ErrorVariable errors -ErrorAction SilentlyContinue
    if (-not $ok) {
        $msg = ($errors | ForEach-Object { $_.Exception.Message }) -join '; '
        $script:bad.Add("$where : $msg")
    }
}

# A wrapper file such as {"requirements": [ ... ]}: validate each item.
function Test-WrappedFile([string] $path, [string] $key, [string] $schema) {
    if (-not (Test-Path $path)) { return }
    $rel = [IO.Path]::GetRelativePath($root, $path)
    try { $doc = Get-Content $path -Raw | ConvertFrom-Json -Depth 64 }
    catch { $script:checked++; $script:bad.Add("$rel : not valid JSON: $($_.Exception.Message)"); return }
    if ($null -eq $doc.$key) { $script:checked++; $script:bad.Add("$rel : missing top-level '$key' array"); return }
    $i = 0
    foreach ($item in $doc.$key) {
        Test-Record ($item | ConvertTo-Json -Depth 64 -Compress) $schema "$rel [$key $i]"
        $i++
    }
}

function Test-JsonFile([string] $path, [string] $schema) {
    if (-not (Test-Path $path)) { return }
    Test-Record (Get-Content $path -Raw) $schema ([IO.Path]::GetRelativePath($root, $path))
}

function Test-JsonlFile([string] $path, [string] $schema) {
    if (-not (Test-Path $path)) { return }
    $rel = [IO.Path]::GetRelativePath($root, $path)
    $n = 0
    foreach ($line in Get-Content $path) {
        $n++
        if ($line.Trim() -eq '') { continue }
        Test-Record $line $schema "${rel}:$n"
    }
}

if ($Part -in 'spec', 'all') {
    Test-WrappedFile (Join-Path $out 'spec/requirements.json') 'requirements' 'spec-requirement'
    Test-WrappedFile (Join-Path $out 'spec/charters.json') 'charters' 'charter'
}
if ($Part -in 'explore', 'all') {
    $runs = Get-ChildItem (Join-Path $out 'explore') -Directory -Filter 'run-*' -ErrorAction SilentlyContinue
    if ($Run) { $runs = $runs | Where-Object Name -eq $Run }
    foreach ($r in $runs) {
        Test-JsonFile (Join-Path $r.FullName 'session.json') 'explore-session'
        Test-JsonlFile (Join-Path $r.FullName 'steps.jsonl') 'step'
        Test-WrappedFile (Join-Path $r.FullName 'states.json') 'states' 'state'
        Test-JsonlFile (Join-Path $r.FullName 'notes.jsonl') 'note'
    }
}
if ($Part -in 'nfr', 'all') {
    Test-JsonlFile (Join-Path $out 'nfr/findings.jsonl') 'nfr-finding'
}
if ($Part -in 'app', 'all') {
    $appInput = Join-Path $root "input/apps/$Project.json"
    if (-not (Test-Path $appInput)) { $script:checked++; $script:bad.Add("input/apps/$Project.json : missing") }
    Test-JsonFile $appInput 'app-input'
    Test-JsonFile (Join-Path $root "input/apps/$Project.mapped.json") 'app-map'
}

if ($bad.Count -eq 0) {
    Write-Output "VALID: $checked records checked against schemas/ ($Part)."
    exit 0
}
Write-Output "INVALID: $($bad.Count) of $checked records failed ($Part):"
$bad | ForEach-Object { Write-Output "  $_" }
exit 1
