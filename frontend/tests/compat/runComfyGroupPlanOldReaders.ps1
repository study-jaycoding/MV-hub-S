param(
    [string]$DevRoot = 'D:\ClaudeCode\MV-hub-S-dev',
    # Comma-separated old SHAs: powershell -File passes an array argument as one string.
    [string]$Revisions = 'c9954823,a82fa6c9',
    # A *.case.tsx in this folder, copied into the old copy's tests as *.test.tsx.
    [string]$CaseFile = 'comfyGroupPlanOldReader.case.tsx',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if ($CaseFile -notmatch '^[\w-]+\.case\.tsx$') { throw "CaseFile must be a *.case.tsx name in $PSScriptRoot" }
$case = Join-Path $PSScriptRoot $CaseFile
$targets = @($Revisions -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($targets.Count -eq 0) { throw 'No revisions' }
function Invoke-RepoGit([string[]]$GitArgs) {
    $result = & git.exe -C $root @GitArgs
    if ($LASTEXITCODE -ne 0) { throw "git $GitArgs failed ($LASTEXITCODE)" }
    return $result
}
function ConvertTo-NormalizedPath([string]$Path) {
    $path = $Path.Replace('/', '\')
    if ($path.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) { $path = '\\' + $path.Substring(8) }
    elseif ($path.StartsWith('\\?\', [StringComparison]::OrdinalIgnoreCase)) { $path = $path.Substring(4) }
    return [IO.Path]::GetFullPath($path).TrimEnd('\').ToUpperInvariant()
}
if (([IO.Path]::GetFullPath((Invoke-RepoGit -GitArgs @('rev-parse', '--show-toplevel')))).TrimEnd('\') -ne $root.TrimEnd('\')) { throw 'Wrong repository root' }
$caseHash = (Get-FileHash -LiteralPath $case -Algorithm SHA256).Hash
$devLock = Join-Path $DevRoot 'frontend\package-lock.json'
$devModules = Join-Path $DevRoot 'frontend\node_modules'
$normalizedDevModules = ConvertTo-NormalizedPath $devModules
if (!(Test-Path -LiteralPath $devLock) -or !(Test-Path -LiteralPath $devModules)) { throw 'Dev dependencies are unavailable; installation is forbidden' }
$devLockHash = (Get-FileHash -LiteralPath $devLock -Algorithm SHA256).Hash
$previousRoot = $env:MVHUB_OLD_READER_ROOT
$previousSha = $env:MVHUB_OLD_READER_SHA
$results = [Collections.Generic.List[object]]::new()
try {
    foreach ($revision in $targets) {
        $sha = $revision
        $testExit = $null
        try {
            $sha = Invoke-RepoGit -GitArgs @('rev-parse', "$revision^{commit}")
            $copy = [IO.Path]::GetFullPath((Join-Path $root ('.tmp-comfy-old-' + $revision + '-' + [guid]::NewGuid().ToString('N'))))
            if (!$copy.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Temporary copy must be inside this workroom' }
            $testName = $CaseFile -replace '\.case\.tsx$', '.test.tsx'
            $test = Join-Path $copy "frontend\tests\$testName"
            $modules = Join-Path $copy 'frontend\node_modules'
            Write-Output "SHA=$sha CASE_SHA256=$caseHash ROOT=$copy"
            Write-Output "COMMAND: npm.cmd test -- --configLoader runner tests/$testName --reporter verbose"
            if ($DryRun) {
                Write-Output 'DRY-RUN: no worktree, junction or test created'
                $results.Add([pscustomobject]@{ SHA = $sha; Status = 'DRY-RUN'; TestExit = $null })
                continue
            }
            $created = $false
            try {
                Invoke-RepoGit -GitArgs @('worktree', 'add', '--detach', $copy, $sha) | Out-Null
                $created = $true
                if ((& git.exe -C $copy rev-parse HEAD) -ne $sha -or $LASTEXITCODE -ne 0) { throw 'Copy HEAD mismatch' }
                if (& git.exe -C $copy status --porcelain --untracked-files=all) { throw 'Copy is not clean before test' }
                if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect copy status' }
                $lockHash = (Get-FileHash -LiteralPath (Join-Path $copy 'frontend\package-lock.json') -Algorithm SHA256).Hash
                if ($lockHash -ne $devLockHash) { throw "package-lock.json differs at $sha; do not link or install dependencies" }
                New-Item -ItemType Junction -Path $modules -Target $devModules | Out-Null
                Copy-Item -LiteralPath $case -Destination $test
                if ((Get-FileHash -LiteralPath $test -Algorithm SHA256).Hash -ne $caseHash) { throw 'Copied test differs' }
                $env:MVHUB_OLD_READER_ROOT = $copy
                $env:MVHUB_OLD_READER_SHA = $sha
                Push-Location (Join-Path $copy 'frontend')
                try {
                    & npm.cmd test -- --configLoader runner "tests/$testName" --reporter verbose
                    $testExit = $LASTEXITCODE
                    Write-Output "RESULT SHA=$sha EXIT=$testExit COMMAND=npm.cmd test -- --configLoader runner tests/$testName --reporter verbose"
                } finally { Pop-Location }
                if ($testExit -ne 0) { throw "Old reader test failed: $sha ($testExit)" }
            } finally {
                if ($created) {
                    if (Test-Path -LiteralPath $test) { Remove-Item -LiteralPath $test }
                    if (Test-Path -LiteralPath $modules) {
                        $junction = Get-Item -LiteralPath $modules -Force
                        $junctionTargets = @($junction.Target | ForEach-Object { ConvertTo-NormalizedPath $_ })
                        if ($junction.LinkType -ne 'Junction' -or $junctionTargets -notcontains $normalizedDevModules) { throw 'Unexpected node_modules; refusing cleanup' }
                        # Directory.Delete removes the junction itself, never the dev dependency tree.
                        [IO.Directory]::Delete($modules)
                    }
                    $dirty = & git.exe -C $copy status --porcelain --untracked-files=all
                    if ($LASTEXITCODE -ne 0 -or $dirty) { throw "Copy changed; retained for inspection: $copy ($dirty)" }
                    Write-Output "CLEAN SHA=$sha ROOT=$copy"
                    Invoke-RepoGit -GitArgs @('worktree', 'remove', $copy) | Out-Null
                }
            }
            $results.Add([pscustomobject]@{ SHA = $sha; Status = 'PASS'; TestExit = $testExit })
        } catch {
            $results.Add([pscustomobject]@{ SHA = $sha; Status = 'FAIL'; TestExit = $testExit; Message = $_.Exception.Message })
            Write-Output "FAILED SHA=$sha TEST_EXIT=$testExit ERROR=$($_.Exception.Message)"
        }
    }
} finally {
    $env:MVHUB_OLD_READER_ROOT = $previousRoot
    $env:MVHUB_OLD_READER_SHA = $previousSha
}

foreach ($result in $results) { Write-Output ('SUMMARY ' + ($result | ConvertTo-Json -Compress)) }
if (@($results | Where-Object { $_.Status -eq 'FAIL' }).Count -gt 0) { exit 1 }
exit 0
