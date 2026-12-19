# Explicit offline provisioning of Trutina's trusted bridge and executable digest list.
[CmdletBinding()]
param(
    [string]$NodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source,
    [string]$MediaBin = 'E:\Tools\ffmpeg\ffmpeg-9.0.2-essentials_build\bin'
)
$ErrorActionPreference = 'Stop'
$base = 'E:\agent\codex\tmp\trutina-plugins'
$program = "$base\program"
$private = "$program\.host"
$work = "$base\work"
$source = Join-Path $PSScriptRoot 'plugin-sandbox.cs'
$compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$profileName = 'Trutina.Plugins.Local.v1'

# Only explicit preparation can create this fixed local profile. No ambient or network capabilities.
function Initialize-TrutinaProfile {
    if (-not ('TrutinaProfileV1' -as [type])) {
        Add-Type -TypeDefinition @'
// Native profile provisioning, intentionally absent from the runtime bridge.
using System;
using System.Runtime.InteropServices;
public static class TrutinaProfileV1 {
    [DllImport("userenv.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
    public static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, uint count, out IntPtr sid);
    [DllImport("userenv.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
    public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")] public static extern IntPtr FreeSid(IntPtr sid);
}
'@
    }
    $derived = [IntPtr]::Zero
    $created = [IntPtr]::Zero
    try {
        $hr = [TrutinaProfileV1]::DeriveAppContainerSidFromAppContainerName($profileName, [ref]$derived)
        [Runtime.InteropServices.Marshal]::ThrowExceptionForHR($hr)
        $identity = [Security.Principal.SecurityIdentifier]::new($derived)
        $mapping = "HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings\$($identity.Value)"
        if (-not (Test-Path -LiteralPath $mapping)) {
            $hr = [TrutinaProfileV1]::CreateAppContainerProfile($profileName, 'Trutina Local Plugins',
                'Offline local geometry and media workers', [IntPtr]::Zero, 0, [ref]$created)
            if ($hr -ne -2147024713) { # ERROR_ALREADY_EXISTS can also occur during simultaneous preparation.
                [Runtime.InteropServices.Marshal]::ThrowExceptionForHR($hr)
                if ([Security.Principal.SecurityIdentifier]::new($created).Value -ne $identity.Value) { throw 'Unexpected AppContainer SID' }
            }
        }
        if ((Get-ItemProperty -LiteralPath $mapping -Name Moniker).Moniker -ine $profileName) {
            throw 'Unexpected local profile mapping'
        }
        return $identity
    } finally {
        if ($created -ne [IntPtr]::Zero) { [void][TrutinaProfileV1]::FreeSid($created) }
        if ($derived -ne [IntPtr]::Zero) { [void][TrutinaProfileV1]::FreeSid($derived) }
    }
}

# Refuse junctions before touching any child, including the build outputs.
function Assert-SandboxPath([string]$Path) {
    for ($p = $Path; $p -and $p.Length -gt 3; $p = [IO.Path]::GetDirectoryName($p)) {
        if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point: $p" }
    }
}

# Protect host credentials and staging separately from the read-only program tree.
function Initialize-SandboxDirectory([string]$Path, [bool]$Readable) {
    Assert-SandboxPath ([IO.Path]::GetDirectoryName($Path))
    [void][IO.Directory]::CreateDirectory($Path)
    Assert-SandboxPath $Path
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me.Value) { throw "Unexpected owner: $Path" }
    $before = $acl.GetSecurityDescriptorSddlForm('Access')
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) {
        $acl.RemoveAccessRuleSpecific($rule)
    }
    foreach ($sid in $me,([Security.Principal.SecurityIdentifier]'S-1-5-18')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    if ($Readable) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $packageSid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    }
    if ($acl.GetSecurityDescriptorSddlForm('Access') -cne $before) {
        # Apply only the DACL. Replaying the entire descriptor can request SACL privileges.
        $access = [Security.AccessControl.DirectorySecurity]::new()
        $access.SetSecurityDescriptorSddlForm($acl.GetSecurityDescriptorSddlForm('Access'), 'Access')
        $directory = [IO.DirectoryInfo]::new($Path)
        if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($directory, $access) }
        else { $directory.SetAccessControl($access) }
    }
}

# Use content identities so an existing binary is never silently trusted after a swap.
function Get-SandboxDigest([string]$Path) {
    Assert-SandboxPath $Path
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

if ([IO.DriveInfo]::new('E').DriveFormat -ne 'NTFS') { throw 'NTFS required' }
if ($env:HARNESS_PROTECT_SYSTEM_DRIVE -ne '1' -or $env:TEMP -notlike 'E:\agent\codex\tmp\*' -or
    $env:TMP -notlike 'E:\agent\codex\tmp\*') { throw 'Use a private E: temp directory and enable system drive protection' }
Assert-SandboxPath ([IO.Path]::GetDirectoryName($base))
[void][IO.Directory]::CreateDirectory($base)
Assert-SandboxPath $base
$packageSid = Initialize-TrutinaProfile
if (![IO.Directory]::Exists($program)) { Initialize-SandboxDirectory $program $false }
Assert-SandboxPath $program
Initialize-SandboxDirectory $private $false
Initialize-SandboxDirectory $program $true
Initialize-SandboxDirectory $work $false
# Approve only the three reviewed local executables. Never replace a different installed tool.
$tools = [ordered]@{
    'node.exe' = 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3'
    'ffmpeg.exe' = '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec'
    'ffprobe.exe' = 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52'
}
foreach ($name in $tools.Keys) {
    $path = if ($name -eq 'node.exe') { $NodePath } else { Join-Path $MediaBin $name }
    if ((Get-SandboxDigest $path) -ne $tools[$name]) { throw "Unexpected source digest: $name" }
    $destination = Join-Path $program $name
    if (-not [IO.File]::Exists($destination)) { [IO.File]::Copy($path,$destination,$false) }
    if ((Get-SandboxDigest $destination) -ne $tools[$name]) { throw "Unexpected installed digest: $name" }
}
$sourceHash = Get-SandboxDigest $source
$bridge = "$private\plugin-sandbox.exe"
$manifest = "$private\pins.json"
$prior = $null
if ([IO.File]::Exists($manifest)) {
    Assert-SandboxPath $manifest
    $prior = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
}
if ([IO.File]::Exists($bridge) -and (Get-SandboxDigest $bridge) -ne $prior.bridge) { throw 'Unexpected bridge digest' }
if (![IO.File]::Exists($bridge) -or $sourceHash -ne $prior.source) {
    # Compile to a fresh name so compiler errors cannot replace a known-good bridge.
    $candidate = "$private\bridge-$([guid]::NewGuid().ToString('N')).exe"
    & $compiler /nologo /noconfig /reference:System.dll,System.Core.dll /unsafe+ /optimize+ /platform:x64 /target:exe /warnaserror+ "/out:$candidate" $source
    if ($LASTEXITCODE -ne 0) { throw 'Sandbox compilation failed' }
    if ([IO.File]::Exists($bridge)) { [IO.File]::Replace($candidate,$bridge,[NullString]::Value) }
    else { [IO.File]::Move($candidate,$bridge) }
}
$pins = [ordered]@{profile=$profileName;packageSid=$packageSid.Value;source=$sourceHash;bridge=(Get-SandboxDigest $bridge);tools=$tools}
$json = ConvertTo-Json -InputObject $pins -Compress
if (![IO.File]::Exists($manifest) -or [IO.File]::ReadAllText($manifest) -cne $json) {
    $pending = "$private\pins-$([guid]::NewGuid().ToString('N')).json"
    [IO.File]::WriteAllText($pending,$json,[Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($manifest)) { [IO.File]::Replace($pending,$manifest,[NullString]::Value) }
    else { [IO.File]::Move($pending,$manifest) }
}
$pins
