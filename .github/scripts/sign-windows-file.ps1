param(
  [Parameter(Mandatory = $true)][string] $FilePath,
  [switch] $VerifyOnly
)

$ErrorActionPreference = 'Stop'
if ($env:CERTUM_THUMBPRINT -notmatch '^[A-Fa-f0-9]{40}$' -or
    [string]::IsNullOrWhiteSpace($env:CERTUM_PUBLISHER_NAME)) {
  throw 'Certum certificate identity is missing or invalid.'
}
if (-not $VerifyOnly) {
  $sdkBins = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $signTool = Get-ChildItem -Path "$sdkBins\*\x64\signtool.exe" -File |
    Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $signTool) { throw 'Windows SDK x64 SignTool was not found.' }
  & $signTool.FullName sign /sha1 $env:CERTUM_THUMBPRINT /fd SHA256 /tr http://time.certum.pl /td SHA256 $FilePath
  if ($LASTEXITCODE -ne 0) { throw "SignTool failed with exit code $LASTEXITCODE." }
}

$signature = Get-AuthenticodeSignature -LiteralPath $FilePath
if ($signature.Status -ne 'Valid' -or
    $signature.SignerCertificate.Thumbprint -ne $env:CERTUM_THUMBPRINT -or
    -not $signature.TimeStamperCertificate) {
  throw "Expected a valid timestamped Certum signature on $FilePath (status: $($signature.Status))."
}
$publisher = $signature.SignerCertificate.GetNameInfo(
  [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
if ($publisher -cne $env:CERTUM_PUBLISHER_NAME) { throw "Unexpected Authenticode publisher: $publisher" }
if (-not $VerifyOnly -and $env:CERTUM_SIGNING_RECEIPTS) {
  (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant() >> $env:CERTUM_SIGNING_RECEIPTS
}
Write-Host "Verified Authenticode signature and timestamp on $FilePath"
