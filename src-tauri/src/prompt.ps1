# Evaluated after PowerShell loads the user's profile, only in this session.
$global:__LumenOriginalPrompt = $function:prompt
function global:prompt {
    $text = & $global:__LumenOriginalPrompt
    if ($PWD.Provider.Name -eq 'FileSystem') {
        $directory = $PWD.ProviderPath
        $name = [IO.Path]::GetFileName($directory)
        if (!$name) { $name = $directory }
        $Host.UI.RawUI.WindowTitle = 'PowerShell ' + [char]183 + ' ' + $name
        [Console]::Write(([string][char]27 + ']9;9;' + $directory + [char]7))
    }
    $text
}

if (!(Get-Command Show-Lumen -ErrorAction SilentlyContinue)) {
    function global:Show-Lumen([Parameter(Mandatory)][string]$Path) {
        $file = Get-Item -LiteralPath $Path -ErrorAction Stop
        if ($file -is [IO.FileSystemInfo]) { $file.FullName }
    }
    if (!(Get-Command term -ErrorAction SilentlyContinue)) {
        function global:term(
            [Parameter(Mandatory)][ValidateSet('image','preview','inline')][string]$Action,
            [Parameter(Mandatory)][string]$Path
        ) {
            $item = Get-Item -LiteralPath $Path -ErrorAction Stop
            if ($item -isnot [IO.FileInfo]) { throw 'Expected a file.' }
            if ($Action -eq 'inline') {
                if ($item.Extension -notin '.png','.jpg','.jpeg','.gif','.webp' -or $item.Length -gt 6MB) {
                    throw 'Use term preview for documents or images over 6 MiB.'
                }
                $data = [IO.File]::ReadAllBytes($item.FullName)
                $payload = [Convert]::ToBase64String($data)
                # ConPTY can redraw a resized grid without the image. Preserve a
                # clickable source and a history entry independent of the pixels.
                $url = [Uri]::new($item.FullName).AbsoluteUri
                $esc = [string][char]27
                [Console]::WriteLine(($esc + ']8;;' + $url + '#lumen-inline' + [char]7 + 'Open original' + $esc + ']8;;' + [char]7))
                [Console]::WriteLine(([string][char]27 + ']1337;File=inline=1;size=' + $data.Length + ':' + $payload + [char]7))
            } else {
                # Explicit preview requests work even when output scanning is off.
                & $env:LUMEN_EXE --preview $env:LUMEN_SESSION_ID $item.FullName | Out-Null
            }
        }
    }
}
