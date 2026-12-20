param(
    [Parameter(Mandatory=$true)][int]$TargetPid,
    [Parameter(Mandatory=$true)][int]$ExpectedParent,
    [Parameter(Mandatory=$true)][string]$ExpectedCreation,
    [string]$HostNode, [string]$AgyBinDir, [switch]$ProveImage
)
$ErrorActionPreference = 'Stop'
if ($TargetPid -lt 1 -or $ExpectedParent -lt 1) { exit 2 }
$filter = "ProcessId = $TargetPid AND ParentProcessId = $ExpectedParent AND Name = 'node.exe'"
$properties = @('ProcessId','ParentProcessId','CreationDate','Name')
function Get-OwnedNode([string]$extraFilter) {
    $process = Get-CimInstance Win32_Process -Filter ($filter + $extraFilter) -Property $properties
    if ($null -eq $process -or $process.CreationDate.ToUniversalTime().ToString('o') -ne $ExpectedCreation) { return }
    $process
}
if ($null -eq (Get-OwnedNode '')) { exit 3 }
$started = [Diagnostics.Stopwatch]::StartNew()
# Filter inside the OS provider. PowerShell never retrieves CommandLine or the
# environment. Matches describe text markers, not the owner or trust of a service.
$checks = [ordered]@{
    OMA_STDIO_ENTRY = 'oma-mcp-stdio.js'
    NPX_ENTRY = 'npx-cli.js'
    NPM_ENTRY = 'npm-cli.js'
    AGY_NAME = 'antigravity'
    MCP_SDK = '@modelcontextprotocol/'
    CHROME_DEVTOOLS_MCP = 'chrome-devtools-mcp'
    PLAYWRIGHT_MCP = '@playwright/mcp'
    CONTEXT7_MCP = 'context7-mcp'
    MCP_SERVER_TOKEN = 'mcp-server'
    NODE_TYPE_SCRIPT = '.mjs'
    NODE_TYPE_COMMONJS = '.cjs'
    NODE_TYPE_JAVASCRIPT = '.js'
}
$result = [ordered]@{identityMatched=$true;argvMarkers=@();scanComplete=$false}
if ($ProveImage) {
    $imageRow = Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath
    if ($null -eq $imageRow -or $imageRow.CreationDate.ToUniversalTime().ToString('o') -ne $ExpectedCreation) { exit 3 }
    $image = $imageRow.ExecutablePath
    if ($image -and [IO.Path]::IsPathRooted($image) -and [IO.Path]::GetFileName($image) -ieq 'node.exe') {
        $pinned = [IO.Path]::GetFullPath($image)
        $origin = if ($pinned -ieq $HostNode) { 'HOST_NODE_BINARY' }
          elseif ($AgyBinDir -and $pinned.StartsWith($AgyBinDir.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)) { 'IN_AGY_BIN_DIRECTORY' }
          else { 'OTHER_NODE_BINARY' }
        $imageStream=[IO.File]::OpenRead($pinned)
        $hasher=[Security.Cryptography.SHA256]::Create()
        try { $digest=[BitConverter]::ToString($hasher.ComputeHash($imageStream)).Replace('-','').ToLowerInvariant() }
        finally { $hasher.Dispose();$imageStream.Dispose() }
        $result.image=@{kind=$origin;sha256=$digest}
    }
}
$matched = @()
foreach ($key in $checks.Keys) {
    if ($null -ne (Get-OwnedNode (" AND CommandLine LIKE '%" + $checks[$key] + "%'"))) { $matched += $key }
    if ($started.ElapsedMilliseconds -gt 2500) { break }
}
$result.argvMarkers=$matched
$result.scanComplete=($started.ElapsedMilliseconds -le 2500 -and $null -ne (Get-OwnedNode ''))
[pscustomobject]$result | ConvertTo-Json -Depth 4 -Compress
