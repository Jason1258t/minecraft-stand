# Запуск в пользовательской сессии Windows. Только измерения, без изменения WSL или служб.
param([Parameter(Mandatory=$true)][string]$Sample)
$ErrorActionPreference = 'Stop'
while ($true) {
    $os = Get-CimInstance Win32_OperatingSystem
    $load = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime
    if ($null -eq $load) { throw 'Нет данных CPU' }
    $json = @{observedAt=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();cpu=[int]$load;freeMiB=[math]::Floor($os.FreePhysicalMemory/1024)} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText("$Sample.tmp",$json)
    Move-Item -LiteralPath "$Sample.tmp" -Destination $Sample -Force
    Start-Sleep -Seconds 2
}
