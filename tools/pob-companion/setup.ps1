# Links this PC to the Codex bridge. Started by "Set up Codex link.bat".
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
. (Join-Path $PSScriptRoot "credential.ps1")

# Accepts the bare value, or the whole "CF-Access-Client-Id: value" line Cloudflare shows
function Get-PastedValue([string]$Text) {
	return ($Text -replace '^\s*CF-Access-Client-(Id|Secret)\s*:', '').Trim().Trim('"').Trim()
}

function Get-HostName([string]$Text) {
	return (($Text.Trim() -replace '^https://', '') -replace '/.*$', '').ToLowerInvariant()
}

function Find-Node {
	$command = Get-Command node.exe -ErrorAction SilentlyContinue
	if ($command) { return $command.Source }
	$installed = Join-Path $env:ProgramFiles "nodejs\node.exe"
	if (Test-Path $installed) { return $installed }
	return $null
}

# Sends an empty message on purpose. The bridge checks who is calling before it looks at the message, so
# "400 bad message" proves the token belongs to a PC, and nothing is stored.
function Test-Link([string]$HostName, [string]$Id, [string]$Secret) {
	try {
		$response = Invoke-WebRequest -Uri "https://$HostName/v1/observations" -Method Post -Body "{}" -ContentType "application/json" `
			-Headers @{ "CF-Access-Client-Id" = $Id; "CF-Access-Client-Secret" = $Secret } -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 20
		return [int]$response.StatusCode
	} catch {
		if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
		return 0
	}
}

function Install-Link {
	Write-Host ""
	Write-Host "Link this PC to Codex" -ForegroundColor Cyan
	Write-Host "Codex will be able to see a few numbers from the build you have open. It cannot change anything."
	Write-Host ""

	$node = Find-Node
	if (-not $node) {
		Write-Host "This needs Node.js, a free program from nodejs.org, which is not on this PC."
		if ((Read-Host "Install it now? Type Y and press Enter") -notmatch '^\s*y') { return "Stopped. Nothing was changed." }
		& winget.exe install --id OpenJS.NodeJS.LTS --exact --source winget
		$node = Find-Node
		if (-not $node) { return "Node.js did not install. Get it from https://nodejs.org, then run this again." }
	}
	$major = [int]((& $node --version) -replace '^v(\d+)\..*$', '$1')
	if ($major -lt 18) { return "Node.js on this PC is too old. Install the current version from https://nodejs.org, then run this again." }

	if ([PobCodexLink.Credentials]::Read($CredentialName)) {
		Write-Host "This PC is already linked."
		$choice = Read-Host "Type R to replace the token, U to unlink this PC, or just press Enter to leave it"
		if ($choice -match '^\s*u') {
			[PobCodexLink.Credentials]::Delete($CredentialName)
			return "Unlinked. The token has been removed from this PC."
		}
		if ($choice -notmatch '^\s*r') { return "Left as it was." }
	}

	Write-Host "Paste each value and press Enter. Right-click pastes in this window."
	$hostName = Get-HostName (Read-Host "1. Bridge address")
	if ($hostName -notmatch '^[a-z0-9-]+(\.[a-z0-9-]+)+$') { return "That is not a web address. Run this again." }
	$id = Get-PastedValue (Read-Host "2. Client ID")
	if ($id -notmatch '^[0-9A-Za-z]+\.access$') { return "That is not a Client ID; it should end in .access. Run this again." }
	$secure = Read-Host "3. Client Secret (it will show as stars)" -AsSecureString
	$secret = Get-PastedValue ((New-Object Net.NetworkCredential("", $secure)).Password)
	if ($secret -notmatch '^[0-9A-Za-z]{32,}$') { return "That is not a Client Secret. Run this again." }

	Write-Host ""
	Write-Host "Checking with Cloudflare..."
	switch (Test-Link $hostName $id $secret) {
		400 { }
		401 { return "Cloudflare did not accept that Client ID and Client Secret. Check both and run this again." }
		403 { return "That token is not for a PC. Use the one made for this PC, not the one Codex uses." }
		0 { return "Could not reach the bridge. Check the address and your internet connection, then run this again." }
		default { return "The bridge gave an unexpected answer ($_). Nothing was saved." }
	}

	$salt = New-Object byte[] 32
	$random = [Security.Cryptography.RandomNumberGenerator]::Create()
	$random.GetBytes($salt)
	$random.Dispose()
	$value = @{ host = $hostName; id = $id; secret = $secret; salt = [Convert]::ToBase64String($salt) } | ConvertTo-Json -Compress
	[PobCodexLink.Credentials]::Write($CredentialName, "codex-bridge", $value)
	return 'Done. This PC is linked. From now on, start Path of Building with "Run AI PoB.bat".'
}

if ($MyInvocation.InvocationName -ne ".") {
	try {
		$message = Install-Link
	} catch {
		$message = "Something went wrong: $($_.Exception.Message)"
	}
	Write-Host ""
	Write-Host $message -ForegroundColor Cyan
	Write-Host ""
	Read-Host "Press Enter to close" | Out-Null
}
