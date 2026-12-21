# Loaded in the pane's PowerShell only. The explicit launchers also work with
# profile-defined aliases/functions. Automatic integration never replaces them.
function global:Start-LumenCodex { Invoke-LumenAgent codex codex $args }
function global:Start-LumenClaude { Invoke-LumenAgent claude claude $args }

function global:Invoke-LumenAgent($Agent, $Command, [object[]]$Arguments) {
    $id = $env:LUMEN_SESSION_ID
    $exe = $env:LUMEN_EXE
    $uuid = [guid]::Empty
    # In cargo tests current_exe() points back at the Rust test harness.
    if (!$exe -or $exe -match '(^|[\\/])lumenterm-[0-9a-f]+\.exe$' -or
        ![guid]::TryParseExact($id, 'D', [ref]$uuid)) {
        & $Command @Arguments
        return
    }

    $resume = @()
    $verbs = if ($Agent -eq 'codex') { 'resume' } else { '--resume','-r' }
    if ($Arguments.Count -ge 2 -and $Arguments[0] -cin $verbs -and
        [guid]::TryParseExact($Arguments[1], 'D', [ref]$uuid)) {
        $resume = @($uuid.ToString())
    }

    $path = $exe.Replace('\', '/')
    $stream = $null
    try {
        if ($Agent -eq 'codex') {
            # A TOML multiline literal handles paths like D:/O'Brien/My Apps/.
            $q = ([string][char]39) * 3
            if ($path.Contains($q)) { throw 'Unsupported apostrophes in Lumen executable path' }
            $notify = 'notify=[' + $q + $path + $q + ',''--reply'',''' + $id + ''']'
            $prefix = @('-c', $notify)
        } else {
            $hooks = @{}
            foreach ($event in 'SessionStart','Stop') {
                $mode = if ($event -eq 'SessionStart') { '--claude-session' } else { '--reply' }
                $hook = @{ type = 'command'; command = $path; args = @($mode, $id); timeout = 5 }
                $hooks[$event] = @(@{ hooks = @($hook) })
            }
            $settings = @{ hooks = $hooks } | ConvertTo-Json -Depth 8 -Compress
            $name = 'lumen-' + [guid]::NewGuid() + '.json'
            $file = [IO.Path]::Combine([IO.Path]::GetTempPath(), $name)
            $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew)
            try {
                $bytes = [Text.Encoding]::UTF8.GetBytes($settings)
                $stream.Write($bytes, 0, $bytes.Length)
            } finally {
                $stream.Dispose()
            }
            $prefix = @('--settings', $file)
        }

        & $exe --agent $id $Agent start @resume | Out-Null
        try {
            & $Command @prefix @Arguments
        } finally {
            $status = Get-Variable LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
            try { & $exe --agent $id $Agent end | Out-Null }
            finally { $global:LASTEXITCODE = $status }
        }
    } finally {
        if ($stream) { [IO.File]::Delete($file) }
    }
}

# Only bare interactive invocations and explicit UUID resumes opt in. Other
# subcommands, custom flags and pipelines go straight to the installed CLI.
& {
    $proxy = {
        begin {
            $agent = $MyInvocation.MyCommand.Name
            $types = [System.Management.Automation.CommandTypes]'Application,ExternalScript'
            $cli = $ExecutionContext.InvokeCommand.GetCommand($agent, $types)
            if (!$cli) { throw ('Cannot find ' + $agent + ' on PATH') }
            $argv = $args
            $pipeline = $null
            if ($MyInvocation.ExpectingInput) {
                $pipeline = { & $cli @argv }.GetSteppablePipeline()
                $pipeline.Begin($true)
            }
        }
        process {
            if ($pipeline) {
                $pipeline.Process($_)
            } else {
                $uuid = [guid]::Empty
                $verbs = if ($agent -eq 'codex') { 'resume' } else { '--resume','-r' }
                $resume = $argv.Count -eq 2 -and $argv[0] -cin $verbs -and
                    [guid]::TryParseExact($argv[1], 'D', [ref]$uuid)
                if ($MyInvocation.PipelineLength -eq 1 -and (!$argv.Count -or $resume)) {
                    Invoke-LumenAgent $agent $cli $argv
                } else {
                    & $cli @argv
                }
            }
        }
        end {
            if ($pipeline) { $pipeline.End() }
        }
    }
    foreach ($agent in 'codex','claude') {
        $cmd = Get-Command $agent -ErrorAction Ignore
        if ($cmd -and $cmd.CommandType -in 'Application','ExternalScript') {
            Set-Item -LiteralPath ('Function:\global:' + $agent) -Value $proxy
        }
    }
}
