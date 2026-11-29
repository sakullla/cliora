$ErrorActionPreference='Stop'
$ow=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
function AP($p){
if([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint){throw 'agent_remote_permission'}
$a=if([IO.Directory]::Exists($p)){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)}
$s=[Security.Principal.SecurityIdentifier]
if($a.GetOwner($s).Value -notin $ow){throw 'agent_remote_permission'}
foreach($r in $a.GetAccessRules($true,$true,$s)){if($r.AccessControlType -eq 'Allow' -and ($r.FileSystemRights -band 0xD0156) -and $r.IdentityReference.Value -notin $ow){throw 'agent_remote_permission'}}
}
function ED([bool]$c){
$p=$env:LOCALAPPDATA
if(!$p){throw 'agent_remote_permission'}
AP $p
foreach($k in 'Cliora','agent'){
$p=[IO.Path]::Combine($p,$k)
if(![IO.Directory]::Exists($p)){
if(!$c){return $null}
$a=[Security.AccessControl.DirectorySecurity]::new()
$a.SetAccessRuleProtection($true,$false)
foreach($o in $ow){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($o),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))}
[void][IO.Directory]::CreateDirectory($p,$a)
}
AP $p
}
return $p
}
function DG($p){
AP $p
$st=[IO.File]::OpenRead($p);$h=[Security.Cryptography.SHA256]::Create()
try{return [BitConverter]::ToString($h.ComputeHash($st)).Replace('-','').ToLowerInvariant()}finally{$h.Dispose();$st.Dispose()}
}
function WL($o,[string]$l){$b=[Text.Encoding]::ASCII.GetBytes($l+"`n");$o.Write($b,0,$b.Length);$o.Flush()}
function RL($i){
$buf=[Collections.Generic.List[byte]]::new()
while($buf.Count -lt 512){$x=$i.ReadByte();if($x -lt 0){if($buf.Count -eq 0){return $null};break};if($x -eq 10){break};if($x -ne 13){[void]$buf.Add([byte]$x)}}
return [Text.Encoding]::ASCII.GetString($buf.ToArray())
}
function SA($o,[string]$ap){
WL $o 'CLIORA_AGENT_READY'
$si=[Diagnostics.ProcessStartInfo]::new();$si.FileName=$ap;$si.Arguments='--stdio';$si.UseShellExecute=$false
$ch=[Diagnostics.Process]::Start($si)
try{$ch.WaitForExit();exit $ch.ExitCode}finally{$ch.Dispose()}
}
$inc=$null;$nx=$null
try{
$so=[Console]::OpenStandardOutput();$si=[Console]::OpenStandardInput()
$ar=$env:PROCESSOR_ARCHITEW6432;if(!$ar){$ar=$env:PROCESSOR_ARCHITECTURE}
$d=ED $false;$ins='none';$ip=$null
if($d){
$pt=[IO.Path]::Combine($d,'current.sha256')
if([IO.File]::Exists($pt)){
AP $pt;$cu=[IO.File]::ReadAllText($pt).Trim()
if($cu -cmatch '\A[0-9a-f]{64}\z'){$ca=[IO.Path]::Combine($d,"cliora-remote-agent-$cu.exe");if([IO.File]::Exists($ca) -and (DG $ca) -ceq $cu){$ins=$cu;$ip=$ca}}
}
}
if($expected -and $ins -ceq $expected -and $ip){SA $so $ip}
WL $so ("CLIORA_AGENT_NEED system=Windows arch={0} installed={1}" -f $ar,$ins)
$ln=RL $si;if(!$ln){exit 0}
$ps=$ln.Split(' ');$cm=$ps[0]
if($cm -eq 'ABORT'){exit 0}
if($cm -eq 'EXEC'){
$sh=if($ps.Length -ge 2){$ps[1]}else{''}
if($sh -cnotmatch '\A[0-9a-f]{64}\z' -or !$d){throw 'agent_bootstrap_failed'}
$ap=[IO.Path]::Combine($d,"cliora-remote-agent-$sh.exe")
if(![IO.File]::Exists($ap)){throw 'agent_bootstrap_failed'}
if((DG $ap) -cne $sh){throw 'agent_digest_mismatch'}
SA $so $ap
}
if($cm -eq 'INSTALL'){
if($ps.Length -lt 3){throw 'agent_bootstrap_failed'}
$sh=$ps[1];$le=[int64]$ps[2]
if($sh -cnotmatch '\A[0-9a-f]{64}\z' -or $le -le 0){throw 'agent_bootstrap_failed'}
$d=ED $true;$ap=[IO.Path]::Combine($d,"cliora-remote-agent-$sh.exe");$pt=[IO.Path]::Combine($d,'current.sha256')
$g=[Guid]::NewGuid().ToString('N');$inc=[IO.Path]::Combine($d,".incoming-$g.exe");$nx=[IO.Path]::Combine($d,".incoming-$g.sha256")
$fw=[IO.File]::Open($inc,'CreateNew','Write','None')
try{$b=[byte[]]::new(32768);$rem=$le;while($rem -gt 0){$n=$si.Read($b,0,[int][Math]::Min($b.Length,$rem));if($n -le 0){throw 'agent_bootstrap_failed'};$fw.Write($b,0,$n);$rem-=$n}}finally{$fw.Dispose()}
if((DG $inc) -cne $sh){throw 'agent_digest_mismatch'}
if(![IO.File]::Exists($ap)){[IO.File]::Move($inc,$ap)}elseif((DG $ap) -cne $sh){[IO.File]::Replace($inc,$ap,$null)}
[IO.File]::WriteAllText($nx,$sh,[Text.Encoding]::ASCII)
if([IO.File]::Exists($pt)){AP $pt;[IO.File]::Replace($nx,$pt,$null)}else{[IO.File]::Move($nx,$pt)}
SA $so $ap
}
throw 'agent_bootstrap_failed'
}catch{
$m=$_.Exception.Message
$c=if($_.Exception -is [UnauthorizedAccessException]){'agent_remote_permission'}elseif($m -in 'agent_remote_permission','agent_digest_mismatch','agent_bootstrap_failed'){$m}else{'agent_bootstrap_failed'}
[Console]::Error.WriteLine(("CLIORA_AGENT_ERR {0} {1}" -f $c,$m));exit 2
}finally{foreach($t in $inc,$nx){if($t -and [IO.File]::Exists($t)){[IO.File]::Delete($t)}}}
