param([switch]$Library)
$capriiLibraryOnly=$Library.IsPresent
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.Encoding]::UTF8
[Console]::OutputEncoding=[Text.Encoding]::UTF8
. (Join-Path $PSScriptRoot 'windows-spotify-search.ps1') -Library
function ConvertTo-CapriiCollectionTitle([string]$value) { return (($value.Normalize([Text.NormalizationForm]::FormKC).Trim() -replace '\s+',' ').ToLowerInvariant()) }
function Test-CapriiCollectionVisible($node) { try { return -not $node.Current.IsOffscreen -and -not $node.Current.IsPassword -and $node.Current.IsEnabled } catch { return $false } }
function Get-CapriiCollectionNav($node) {
 if (-not (Test-CapriiCollectionVisible $node)) { return $null }
 if ($node.Current.Name -match '^(Play|Pause|เล่น|หยุด|พัก)(\s|$)') { return $null }
 $pattern=$null
 if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { return @{method='invoke';node=$node} }
 if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { return @{method='select';node=$node} }
 return $null
}
function Get-CapriiLibraryScope($root) {
 $all=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
 $walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker;$found=@();$rootBox=$root.Current.BoundingRectangle
 foreach ($anchor in $all) {
  if (-not (Test-CapriiCollectionVisible $anchor) -or $anchor.Current.Name -notmatch '^((?:(?:Collapse|Expand|Open)\s+)?Your Library|Library|(?:ย่อ|ขยาย|เปิด)?\s*(?:คลังของคุณ|คอลเลกชันของคุณ|คลังเพลงของคุณ))$') { continue }
  $node=$anchor
  for ($depth=0;$depth -lt 6;$depth++) {
   if ($null -eq $node -or $node.Equals($root)) { break }
   $box=$node.Current.BoundingRectangle
   if ($box.Width -gt 0 -and $box.Width -le $rootBox.Width*0.75) {
    $children=$node.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
    $hasLibraryContent=$false
    foreach ($child in $children) { if ((Test-CapriiCollectionVisible $child) -and ($child.Current.ControlType -in @([System.Windows.Automation.ControlType]::List,[System.Windows.Automation.ControlType]::DataGrid,[System.Windows.Automation.ControlType]::ListItem,[System.Windows.Automation.ControlType]::DataItem))) { $hasLibraryContent=$true;break } }
    if ($hasLibraryContent -and $children.Count -le 1800) { $found+=@{node=$node;size=$children.Count;id=($node.GetRuntimeId() -join ',')};break }
   }
   $node=$walker.GetParent($node)
  }
 }
 return $found | Sort-Object size | Select-Object -First 1
}
function Get-CapriiLibraryEntries($scope,[string]$query) {
 if ($null -eq $scope -or -not $query) { return @() }
 $all=$scope.node.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);$results=@();$seen=@{};$key=ConvertTo-CapriiCollectionTitle $query;$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
 foreach ($row in $all) {
  if ($results.Count -ge 60) { break }
  if (-not (Test-CapriiCollectionVisible $row) -or $row.Current.ControlType -notin @([System.Windows.Automation.ControlType]::ListItem,[System.Windows.Automation.ControlType]::DataItem,[System.Windows.Automation.ControlType]::Button,[System.Windows.Automation.ControlType]::Hyperlink)) { continue }
  $children=$row.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);if ($children.Count -gt 100) { continue }
  if (@($children | Where-Object { $_.Current.ControlType -in @([System.Windows.Automation.ControlType]::ListItem,[System.Windows.Automation.ControlType]::DataItem) }).Count) { continue }
  $parent=$walker.GetParent($row);$nested=$false
  while ($null -ne $parent -and -not $parent.Equals($scope.node)) { if ($parent.Current.ControlType -in @([System.Windows.Automation.ControlType]::ListItem,[System.Windows.Automation.ControlType]::DataItem)) { $nested=$true;break };$parent=$walker.GetParent($parent) }
  if ($nested) { continue }
  $texts=@([string]$row.Current.Name);foreach ($child in $children) { if ((Test-CapriiCollectionVisible $child) -and $child.Current.Name) { $texts+=[string]$child.Current.Name } }
  $titleMatch=@($texts | Where-Object { (ConvertTo-CapriiCollectionTitle $_) -ceq $key }).Count -gt 0
  if (-not $titleMatch) { $titleMatch=[string]$row.Current.Name -match ('^'+[Regex]::Escape($query)+'(?:,|\s+[•·]|\s+(?:Playlist|เพลย์ลิสต์)(?:\s|$))') }
  $playlistMarker=@($texts | Where-Object { (ConvertTo-CapriiCollectionTitle $_) -cne $key -and $_ -match '(?:^|[,•·]\s*|\s)(?:Playlist|เพลย์ลิสต์)(?:\s|$|[,•·])' }).Count -gt 0
  if (-not $titleMatch -or -not $playlistMarker) { continue }
  $navigation=$null
  foreach ($node in (@($row)+@($children))) { if ((ConvertTo-CapriiCollectionTitle $node.Current.Name) -ceq $key -or $node.Equals($row)) { $navigation=Get-CapriiCollectionNav $node;if ($null -ne $navigation) { break } } }
  if ($null -eq $navigation) { continue }
  $id=$navigation.node.GetRuntimeId() -join ',';if ($seen.ContainsKey($id)) { continue };$seen[$id]=$true
  $results+=@{id=$id;scope=$scope.id;title=$query;kind='playlist';method=$navigation.method;texts=@($texts | Select-Object -Unique);node=$navigation.node}
 }
 return $results
}
function Get-CapriiLibrarySearch($scope) {
 if ($null -eq $scope) { return $null }
 $all=$scope.node.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);$edits=@();$buttons=@()
 foreach ($node in $all) {
  if (-not (Test-CapriiCollectionVisible $node)) { continue }
  $info=$node.Current
  if ($info.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and ($info.Name -match 'Search|ค้นหา' -or $info.AutomationId -match 'search')) { $p=$null;if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p) -and -not $p.Current.IsReadOnly) { $edits+=@{id=($node.GetRuntimeId() -join ',');scope=$scope.id;mode='edit';value=[string]$p.Current.Value;node=$node} } }
  if ($info.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $info.Name -match 'Search.*(?:Library|collection)|(?:Library|collection).*Search|ค้นหา.*(?:คลัง|คอลเลกชัน)|(?:คลัง|คอลเลกชัน).*ค้นหา') { $p=$null;if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { $buttons+=@{id=($node.GetRuntimeId() -join ',');scope=$scope.id;mode='button';value='';node=$node} } }
 }
 if ($edits.Count -eq 1) { return $edits[0] };if ($edits.Count -eq 0 -and $buttons.Count -eq 1) { return $buttons[0] };return $null
}
function Set-CapriiLibrarySearch($root,$expected,[string]$query,[scriptblock]$guard) {
 $scope=Get-CapriiLibraryScope $root;$field=Get-CapriiLibrarySearch $scope
 if ($null -eq $field -or $field.id -cne $expected.id -or $field.scope -cne $expected.scope -or $field.mode -cne $expected.mode -or $field.value -cne $expected.value) { throw 'Library search changed' }
 & $guard
 if ($field.mode -eq 'button') {
  $field.node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke();$field=$null
  for ($i=0;$i -lt 10;$i++) { Start-Sleep -Milliseconds 80;$scope=Get-CapriiLibraryScope $root;$candidate=Get-CapriiLibrarySearch $scope;if ($null -ne $candidate -and $candidate.mode -eq 'edit') { $field=$candidate;break } }
  if ($null -eq $field) { throw 'Library search edit unavailable' }
 }
 & $guard
 $p=$field.node.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
 if ($p.Current.IsReadOnly -or $p.Current.Value -cne $field.value) { throw 'Library input changed' }
 if ($p.Current.Value -cne $query) { $p.SetValue($query) }
 for ($i=0;$i -lt 10;$i++) { if ($field.node.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value -ceq $query) { return };Start-Sleep -Milliseconds 80 }
 throw 'Library search readback not confirmed'
}
function Test-CapriiCollectionHeading($node) {
 if (-not (Test-CapriiCollectionVisible $node)) { return $false }
 try { $property=[System.Windows.Automation.AutomationProperty]::LookupById(30173);if ($null -ne $property -and [string]$node.GetCurrentPropertyValue($property,$true) -in @('80051','HeadingLevel1')) { return $true } } catch {}
 try { $aria=[System.Windows.Automation.AutomationProperty]::LookupById(30101);if ($null -ne $aria -and [string]$node.GetCurrentPropertyValue($aria,$true) -eq 'heading') { $props=[System.Windows.Automation.AutomationProperty]::LookupById(30102);$level=if ($null -ne $props) { [string]$node.GetCurrentPropertyValue($props,$true) } else { '' };if ($level -notmatch 'level=[2-6]') { return $true } } } catch {}
 return $node.Current.ControlType -in @([System.Windows.Automation.ControlType]::Header,[System.Windows.Automation.ControlType]::HeaderItem) -or $node.Current.LocalizedControlType -match '^(heading|หัวเรื่อง)$'
}
function Get-CapriiCollectionControl($node) {
 if (-not (Test-CapriiCollectionVisible $node) -or $node.Current.Name -match 'video|วิดีโอ') { return $null }
 $action=Get-CapriiSpotifyPlayAction $node
 if ($null -ne $action) { return @{id=($node.GetRuntimeId() -join ',');name=[string]$node.Current.Name;method=$action.method;defaultAction=$action.defaultAction;pause=$false;node=$node;top=$node.Current.BoundingRectangle.Top;left=$node.Current.BoundingRectangle.Left} }
 if ($node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $node.Current.Name -match '^(Pause|หยุด(?:ชั่วคราว)?|พัก)(\s|$)') { $p=$null;if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { return @{id=($node.GetRuntimeId() -join ',');name=[string]$node.Current.Name;method='invoke';defaultAction='';pause=$true;node=$node;top=$node.Current.BoundingRectangle.Top;left=$node.Current.BoundingRectangle.Left} } }
 return $null
}
function Get-CapriiCollectionPage($root,[string]$collection,[string]$query,[string]$playlistId='') {
 $all=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker;$pages=@()
 foreach ($heading in $all) {
  if (-not (Test-CapriiCollectionHeading $heading) -or (Test-CapriiSpotifyPlayerRegion $heading $root)) { continue }
  $title=[string]$heading.Current.Name
  $titleMatches=if ($collection -eq 'liked') { $title -match '^(Liked Songs|เพลงที่ถูกใจ|เพลงที่ชอบ|เพลงที่กดชอบ)$' } else { $query -and (ConvertTo-CapriiCollectionTitle $title) -ceq (ConvertTo-CapriiCollectionTitle $query) }
  if (-not $titleMatches) { continue }
  $node=$heading
  for ($depth=0;$depth -lt 8;$depth++) {
   $node=$walker.GetParent($node);if ($null -eq $node -or $node.Equals($root)) { break }
   $children=$node.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);if ($children.Count -gt 2000) { break }
   $controls=@();$transport=$false;$playlistMarker=$collection -eq 'liked'
   foreach ($child in $children) {
    if (-not (Test-CapriiCollectionVisible $child)) { continue }
    $info=$child.Current
    if ($info.ControlType -eq [System.Windows.Automation.ControlType]::Slider -or $info.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $info.Name -match '^(Next|Previous|Mute|Volume|เพลงถัดไป|เพลงก่อนหน้า|ระดับเสียง)(\s|$)') { $transport=$true;break }
    if ($info.Name -match '^(Playlist|เพลย์ลิสต์)(?:\s|$|[•·])') { $playlistMarker=$true }
    $control=Get-CapriiCollectionControl $child;if ($null -ne $control) { $controls+=$control }
   }
   if ($transport) { break }
   if (-not $playlistMarker -or $controls.Count -eq 0) { continue }
   $ordered=@($controls | Sort-Object top,left);$button=$ordered[0]
   if (@($ordered | Where-Object { $_.top -eq $button.top -and $_.left -eq $button.left }).Count -ne 1) { continue }
   $pages+=@{scope=($node.GetRuntimeId() -join ',');heading=$title;collection=$collection;button=$button;contextActive=$button.pause};break
  }
 }
 $unique=@($pages | Group-Object scope | ForEach-Object { $_.Group[0] });if ($unique.Count -eq 1) { return $unique[0] };return $null
}
function ConvertTo-CapriiLibraryEntry($entry) { return @{id=$entry.id;scope=$entry.scope;title=$entry.title;kind=$entry.kind;method=$entry.method;texts=@($entry.texts)} }
function ConvertTo-CapriiCollectionPage($page) { if ($null -eq $page) { return $null };return @{scope=$page.scope;heading=$page.heading;collection=$page.collection;contextActive=$page.contextActive;button=@{id=$page.button.id;name=$page.button.name;method=$page.button.method;defaultAction=$page.button.defaultAction;pause=$page.button.pause}} }
function Invoke-CapriiLibraryEntry($root,$expected,[string]$query,[scriptblock]$guard) {
 $scope=Get-CapriiLibraryScope $root;$entries=@(Get-CapriiLibraryEntries $scope $query);$matching=@($entries | Where-Object { $_.id -ceq $expected.id -and $_.scope -ceq $expected.scope })
 if ($matching.Count -ne 1 -or $entries.Count -ne 1) { throw 'Playlist entry missing or ambiguous' };$entry=$matching[0]
 if ($entry.title -cne $expected.title -or $entry.kind -cne $expected.kind -or $entry.method -cne $expected.method -or (($entry.texts | ConvertTo-Json -Compress) -cne ($expected.texts | ConvertTo-Json -Compress))) { throw 'Playlist entry changed' }
 & $guard
 if ($entry.method -eq 'invoke') { $entry.node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } elseif ($entry.method -eq 'select') { $entry.node.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } else { throw 'Unsupported library action' }
}
function Invoke-CapriiCollectionPage($root,$expected,[string]$collection,[string]$query,[scriptblock]$guard) {
 $page=Get-CapriiCollectionPage $root $collection $query
 if ($null -eq $page -or $page.contextActive -or $page.scope -cne $expected.scope -or $page.heading -cne $expected.heading -or $page.collection -cne $expected.collection -or $page.button.id -cne $expected.button.id -or $page.button.name -cne $expected.button.name -or $page.button.method -cne $expected.button.method -or $page.button.defaultAction -cne $expected.button.defaultAction -or $page.button.pause -ne $expected.button.pause) { throw 'Collection page or Play changed' }
 & $guard
 if ($page.button.method -eq 'invoke') { $page.button.node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } elseif ($page.button.method -eq 'legacy') { $page.button.node.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern).DoDefaultAction() } else { throw 'Unsupported collection Play' }
}
if ($capriiLibraryOnly) { return }
try {
 $request=[Console]::In.ReadToEnd() | ConvertFrom-Json
 if ($request.kind -notin @('inspect','prepare','open','play') -or $request.collection -notin @('liked','playlist') -or $request.query -and ($request.query -isnot [string] -or $request.query.Length -gt 300)) { throw 'Invalid collection request' }
 $windows=@(Get-Process -Name Spotify -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 });if ($windows.Count -ne 1) { throw 'Spotify window missing or ambiguous' }
 $process=$windows[0];$identity="$($process.Id):$($process.StartTime.ToUniversalTime().Ticks):$($process.MainWindowHandle)"
 if ($request.kind -ne 'inspect' -and $request.window -cne $identity) { throw 'Spotify window changed' }
 $root=[System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
 $guard={ $fresh=Get-Process -Id $process.Id;if ("$($fresh.Id):$($fresh.StartTime.ToUniversalTime().Ticks):$($fresh.MainWindowHandle)" -cne $identity) { throw 'Spotify window changed' } }
 if ($request.kind -eq 'prepare') { Set-CapriiLibrarySearch $root $request.search $request.query $guard;@{ok=$true;confirmed=$true}|ConvertTo-Json -Compress }
 elseif ($request.kind -eq 'open') { Invoke-CapriiLibraryEntry $root $request.entry $request.query $guard;@{ok=$true;opened=$true}|ConvertTo-Json -Compress }
 elseif ($request.kind -eq 'play') { Invoke-CapriiCollectionPage $root $request.page $request.collection $request.query $guard;@{ok=$true;invoked=$true}|ConvertTo-Json -Compress }
 else { $scope=Get-CapriiLibraryScope $root;$search=Get-CapriiLibrarySearch $scope;$publicSearch=$null;if ($search) { $publicSearch=@{id=$search.id;scope=$search.scope;mode=$search.mode;value=$search.value} };@{ok=$true;window=$identity;entries=@(Get-CapriiLibraryEntries $scope $request.query | ForEach-Object { ConvertTo-CapriiLibraryEntry $_ });search=$publicSearch;page=(ConvertTo-CapriiCollectionPage (Get-CapriiCollectionPage $root $request.collection $request.query))}|ConvertTo-Json -Depth 8 -Compress }
} catch { @{ok=$false;code='spotify_library_ui_unavailable'}|ConvertTo-Json -Compress }
