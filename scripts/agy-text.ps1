[CmdletBinding()]
param(
    [Parameter(Mandatory=$true, Position=0)][string]$Prompt,
    [switch]$Json
)
$ErrorActionPreference = 'Stop'
$agyTextRoot = Split-Path -Parent $PSScriptRoot
$agyTextEntry = Join-Path $agyTextRoot 'tools\antigravity-acp-text\cli.js'
if ($Json) {
    & node $agyTextEntry --print $Prompt --output-format json
} else {
    & node $agyTextEntry --print $Prompt
}
exit $LASTEXITCODE
