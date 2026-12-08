# Restores DeepSeek Harness's workspace-write sandbox grant on one folder (dsh-hooks-afkllm, "sandbox heal").
# The same three edits dsh-sandbox-windows-acl makes: an allow ACE for the workspace's capability SID (mask 0x110156 =
# write + delete + delete-child, inherited by everything inside), a deny of delete-child to Everyone (folders only), and
# the Low integrity label (no-write-up, inherited). icacls cannot name these S-1-4 SIDs (error 1332), .NET can.
#   -Check: prints "ok" when all three are in place, else "missing: <what>"; changes nothing.
#   default: adds what is missing, then prints the check again.
param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Sid, [switch]$Check)
$ErrorActionPreference = 'Stop'
$grantMask = 0x110156
$ci = [Security.AccessControl.InheritanceFlags]::ContainerInherit
$oi = [Security.AccessControl.InheritanceFlags]::ObjectInherit
$none = [Security.AccessControl.PropagationFlags]::None
$capSid = New-Object Security.Principal.SecurityIdentifier($Sid)
$world = New-Object Security.Principal.SecurityIdentifier('S-1-1-0')

function Get-Missing {
  $acl = Get-Acl -LiteralPath $Path
  $rules = $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])
  $miss = @()
  if (-not ($rules | Where-Object { $_.IdentityReference -eq $capSid -and $_.AccessControlType -eq 'Allow' -and ([int]$_.FileSystemRights -band $grantMask) -eq $grantMask -and $_.InheritanceFlags -eq ($ci -bor $oi) })) { $miss += 'allow' }
  if (-not ($rules | Where-Object { $_.IdentityReference -eq $world -and $_.AccessControlType -eq 'Deny' -and ([int]$_.FileSystemRights -band 0x40) -and $_.InheritanceFlags -eq $ci })) { $miss += 'deny' }
  # the Low label lives in the SACL; read as SDDL (no audit privilege needed for the label alone): ML;OICI;NW;;;LW
  if ([AfkSandboxLabel]::Get($Path) -notmatch '\(ML;OICI;NW;;;LW\)') { $miss += 'label' }
  $miss
}

Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class AfkSandboxLabel {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetNamedSecurityInfoW(string name, int type, int info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, int rev, int info, out IntPtr str, out int len);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  // SE_FILE_OBJECT = 1, LABEL_SECURITY_INFORMATION = 0x10
  public static string Get(string path) {
    IntPtr sd; uint r = GetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sd);
    if (r != 0) throw new Win32Exception((int)r);
    try {
      IntPtr s; int len;
      if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 0x10, out s, out len)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try { return Marshal.PtrToStringUni(s); } finally { LocalFree(s); }
    } finally { LocalFree(sd); }
  }
}
'@

$missing = @(Get-Missing)
if ($Check -or -not $missing.Count) { if ($missing.Count) { "missing: $($missing -join ',')" } else { 'ok' }; exit 0 }

if ($missing -contains 'allow' -or $missing -contains 'deny') {
  $acl = Get-Acl -LiteralPath $Path
  if ($missing -contains 'deny') {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($world, [Security.AccessControl.FileSystemRights]0x40, $ci, $none, 'Deny')))
  }
  if ($missing -contains 'allow') {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($capSid, [Security.AccessControl.FileSystemRights]$grantMask, ($ci -bor $oi), $none, 'Allow')))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}
if ($missing -contains 'label') { $null = & icacls.exe $Path /setintegritylevel '(OI)(CI)L' }
$after = @(Get-Missing)
if ($after.Count) { "missing: $($after -join ',')"; exit 1 } else { 'repaired' }
