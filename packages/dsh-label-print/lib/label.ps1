param(
  [Parameter(Mandatory = $true)][string]$JobPath,
  [string]$ResultPath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

function Get-Prop {
  param($Object, [string]$Name, $Fallback)
  if ($null -eq $Object) { return $Fallback }
  $prop = $Object.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $Fallback }
  if ($null -eq $prop.Value) { return $Fallback }
  return $prop.Value
}

function Write-Result {
  param($Data)
  $json = $Data | ConvertTo-Json -Depth 12 -Compress
  if ([string]::IsNullOrWhiteSpace($ResultPath)) {
    [Console]::Out.Write($json)
  }
  else {
    [System.IO.File]::WriteAllBytes($ResultPath, [System.Text.Encoding]::UTF8.GetBytes($json))
  }
}

function Convert-CellText {
  param($Value)
  if ($null -eq $Value) { return '' }
  if ($Value -is [string]) { return ($Value -replace "`r`n", "`n" -replace "`r", "`n") }
  if ($Value -is [bool]) { if ($Value) { return 'TRUE' } else { return 'FALSE' } }
  return [string]$Value
}

function Get-PrinterKind {
  param([string]$Name, [string]$Driver)
  $hay = ($Name + ' ' + $Driver)
  if ($hay -match 'PDF|XPS|OneNote|Fax') { return 'virtual' }
  if ($hay -match 'ZDesigner|Zebra|TSC|Godex|Argox|Brother|P-touch|HPRT|Xprinter|SATO|Citizen|Datamax|Intermec|Honeywell|Brady|Markem|Label') { return 'label' }
  return 'generic'
}

# ---------------------------------------------------------------------------
# Text measurement and wrapping
# ---------------------------------------------------------------------------

$script:WrapTokenPattern = '[\u3040-\u30ff\u3001-\u303f\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]|\s+|[^\s\u3040-\u30ff\u3001-\u303f\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]+'
$script:MeasureCache = New-Object 'System.Collections.Generic.Dictionary[string,double]'
$script:MeasureGraphics = $null
$script:FamilyName = 'Arial'
$script:FontCache = @{}
$script:DrawFormat = New-Object System.Drawing.StringFormat
$script:DrawFormat.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
$script:DrawFormat.Trimming = [System.Drawing.StringTrimming]::None
$script:DrawFormat.HotkeyPrefix = [System.Drawing.Text.HotkeyPrefix]::None

function Measure-TextWidth {
  param([string]$Text, [System.Drawing.Font]$Font)
  if ([string]::IsNullOrEmpty($Text)) { return 0.0 }
  if ($null -eq $script:MeasureGraphics) { return [double]($Text.Length * 7) }
  $key = ([int]$Font.Style).ToString() + '|' + $Font.SizeInPoints.ToString([System.Globalization.CultureInfo]::InvariantCulture) + '|' + $Text
  if ($script:MeasureCache.ContainsKey($key)) { return $script:MeasureCache[$key] }
  $width = [double]$script:MeasureGraphics.MeasureString($Text, $Font, [int]::MaxValue, $script:DrawFormat).Width
  if ($script:MeasureCache.Count -lt 20000) { $script:MeasureCache[$key] = $width }
  return $width
}

function Get-WrappedLines {
  param([string]$Text, [System.Drawing.Font]$Font, [double]$MaxWidth, [int]$MaxLines)
  $lines = New-Object System.Collections.Generic.List[string]
  $truncated = $false
  if ($MaxLines -lt 1) { $MaxLines = 1 }
  if ($null -eq $Text) { $Text = '' }
  if ($MaxWidth -lt 4) { $MaxWidth = 4 }
  $segments = @($Text -split "`n")
  for ($s = 0; $s -lt $segments.Count; $s++) {
    if ($lines.Count -ge $MaxLines) { $truncated = $true; break }
    $segment = [string]$segments[$s]
    if ($segment -eq '') { continue }
    $current = ''
    $tokens = [regex]::Matches($segment, $script:WrapTokenPattern)
    for ($t = 0; $t -lt $tokens.Count; $t++) {
      $token = $tokens[$t].Value
      if ($token.Trim().Length -eq 0) {
        if ($current.Length -gt 0) { $current = $current + $token }
        continue
      }
      $candidate = $current + $token
      if ((Measure-TextWidth $candidate $Font) -le $MaxWidth) { $current = $candidate; continue }
      if ($current.Trim().Length -gt 0) {
        [void]$lines.Add($current.TrimEnd())
        $current = ''
        if ($lines.Count -ge $MaxLines) { $truncated = $true; break }
      }
      if ((Measure-TextWidth $token $Font) -le $MaxWidth) { $current = $token; continue }
      $piece = ''
      $chars = $token.ToCharArray()
      for ($c = 0; $c -lt $chars.Length; $c++) {
        $next = $piece + [string]$chars[$c]
        if ((Measure-TextWidth $next $Font) -le $MaxWidth) { $piece = $next; continue }
        if ($piece.Length -gt 0) {
          [void]$lines.Add($piece)
          $piece = ''
          if ($lines.Count -ge $MaxLines) { $truncated = $true; break }
        }
        $piece = [string]$chars[$c]
      }
      if ($truncated) { break }
      if ($piece.Length -gt 0) { $current = $piece }
    }
    if ($truncated) { break }
    if ($current.Trim().Length -gt 0) {
      if ($lines.Count -ge $MaxLines) { $truncated = $true; break }
      [void]$lines.Add($current.TrimEnd())
    }
  }
  if ($lines.Count -eq 0) { [void]$lines.Add('') }
  if ($truncated) {
    $lastIndex = $lines.Count - 1
    $lines[$lastIndex] = $lines[$lastIndex] + [string][char]0x2026
  }
  return [pscustomobject]@{ lines = $lines.ToArray(); truncated = $truncated }
}

function Get-Font {
  param([double]$PointSize, [bool]$Bold)
  $key = $PointSize.ToString([System.Globalization.CultureInfo]::InvariantCulture) + '|' + $Bold
  if ($script:FontCache.ContainsKey($key)) { return $script:FontCache[$key] }
  $style = [System.Drawing.FontStyle]::Regular
  if ($Bold) { $style = [System.Drawing.FontStyle]::Bold }
  $font = New-Object System.Drawing.Font($script:FamilyName, [single]$PointSize, $style, [System.Drawing.GraphicsUnit]::Point)
  $script:FontCache[$key] = $font
  return $font
}

# ---------------------------------------------------------------------------
# Job execution
# ---------------------------------------------------------------------------

$data = @{ ok = $false }
$phase = 'init'
$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

try {
  if (-not (Test-Path -LiteralPath $JobPath)) { throw "job file not found: $JobPath" }
  $resolvedJob = (Resolve-Path -LiteralPath $JobPath).Path
  $job = [System.IO.File]::ReadAllText($resolvedJob, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $mode = [string](Get-Prop $job 'mode' 'print')

  if ($mode -eq 'list') {
    $phase = 'list'
    $defaultName = ''
    try { $defaultName = [string](New-Object System.Drawing.Printing.PrinterSettings).PrinterName } catch { $defaultName = '' }
    $cim = @{}
    try {
      foreach ($item in @(Get-CimInstance -ClassName Win32_Printer -ErrorAction Stop)) { $cim[[string]$item.Name] = $item }
    }
    catch { }
    $printers = @()
    foreach ($entry in [System.Drawing.Printing.PrinterSettings]::InstalledPrinters) {
      $name = [string]$entry
      $driver = ''
      $port = ''
      $offline = $false
      if ($cim.ContainsKey($name)) {
        $record = $cim[$name]
        $driver = [string]$record.DriverName
        $port = [string]$record.PortName
        $offline = [bool]$record.WorkOffline
      }
      $printers += @{
        name    = $name
        driver  = $driver
        port    = $port
        offline = $offline
        default = ($name -eq $defaultName)
        kind    = (Get-PrinterKind $name $driver)
      }
    }

    $software = @()
    $seenNames = @{}
    foreach ($entry in @(
        @{ id = 'BarTender.Application'; name = 'BarTender' },
        @{ id = 'BarTender.Application.11'; name = 'BarTender' },
        @{ id = 'BarTender.Application.10'; name = 'BarTender' },
        @{ id = 'NiceLabel.Application'; name = 'NiceLabel' },
        @{ id = 'CODESOFT.Application'; name = 'CODESOFT' }
      )) {
      try {
        $type = [type]::GetTypeFromProgID($entry.id)
        if ($null -ne $type -and -not $seenNames.ContainsKey($entry.name)) {
          $seenNames[$entry.name] = $true
          $software += @{ name = $entry.name; kind = 'com'; detail = $entry.id }
        }
      }
      catch { }
    }
    $programRoots = @($env:ProgramFiles, [System.Environment]::GetEnvironmentVariable('ProgramFiles(x86)'))
    foreach ($root in $programRoots) {
      if ([string]::IsNullOrWhiteSpace($root)) { continue }
      if (-not (Test-Path -LiteralPath $root)) { continue }
      foreach ($candidate in @(
          @{ path = 'Seagull\BarTender Suite'; name = 'BarTender' },
          @{ path = 'NiceLabel'; name = 'NiceLabel' },
          @{ path = 'Zebra Technologies'; name = 'ZebraDesigner' },
          @{ path = 'Brother'; name = 'Brother' }
        )) {
        $full = Join-Path $root $candidate.path
        if ((Test-Path -LiteralPath $full) -and -not $seenNames.ContainsKey($candidate.name)) {
          $seenNames[$candidate.name] = $true
          $software += @{ name = $candidate.name; kind = 'install'; detail = $full }
        }
      }
    }
    $data = @{ ok = $true; mode = 'list'; default = $defaultName; printers = $printers; software = $software }
  }
  else {
    $phase = 'read-job'
    $labels = @(Get-Prop $job 'labels' @())
    if ($labels.Count -eq 0) { throw 'no labels to print' }
    if ($labels.Count -gt 2000) { throw 'too many labels: ' + $labels.Count + ' (max 2000)' }
    $widthMm = [double](Get-Prop $job 'widthMm' 60)
    $heightMm = [double](Get-Prop $job 'heightMm' 40)
    if ($widthMm -lt 20) { $widthMm = 20 }
    if ($widthMm -gt 300) { $widthMm = 300 }
    if ($heightMm -lt 15) { $heightMm = 15 }
    if ($heightMm -gt 300) { $heightMm = 300 }
    $printerName = [string](Get-Prop $job 'printer' '')
    $dryRun = [bool](Get-Prop $job 'dryRun' $false)
    $outputFile = [string](Get-Prop $job 'outputFile' '')
    $previewDir = [string](Get-Prop $job 'previewPngDir' '')

    $mm = 3.937007874
    $pageW = $widthMm * $mm
    $pageH = $heightMm * $mm

    $phase = 'elements'
    $elements = @()
    $customElements = Get-Prop $job 'elements' $null
    if ($null -ne $customElements) {
      foreach ($entry in @($customElements)) {
        $slot = [string](Get-Prop $entry 'slot' '')
        if ($slot -eq '') { continue }
        $elements += @{
          slot   = $slot
          x      = [double](Get-Prop $entry 'xMm' 2.5) * $mm
          y      = [double](Get-Prop $entry 'yMm' 2) * $mm
          w      = [double](Get-Prop $entry 'widthMm' ($widthMm - 5)) * $mm
          h      = [double](Get-Prop $entry 'heightMm' 6) * $mm
          fontPt = [double](Get-Prop $entry 'fontPt' 9)
          bold   = [bool](Get-Prop $entry 'bold' $false)
          align  = [string](Get-Prop $entry 'align' 'left')
        }
      }
    }
    if ($elements.Count -eq 0) {
      $marginX = 2.5 * $mm
      $marginY = 2.0 * $mm
      $contentW = $pageW - 2 * $marginX
      $titleH = [Math]::Min(7 * $mm, $pageH * 0.22)
      $footerH = [Math]::Min(5.5 * $mm, $pageH * 0.16)
      $gap = 1 * $mm
      $footerY = $pageH - $marginY - $footerH
      $lineTop = $marginY + $titleH + $gap
      $lineArea = ($footerY - $gap) - $lineTop
      if ($lineArea -lt 6) { $lineArea = 6 }
      $lineH = $lineArea / 3
      $elements += @{ slot = 'title'; x = $marginX; y = $marginY; w = $contentW; h = $titleH; fontPt = 10; bold = $true; align = 'left' }
      $elements += @{ slot = 'line1'; x = $marginX; y = $lineTop; w = $contentW; h = $lineH; fontPt = 9; bold = $false; align = 'left' }
      $elements += @{ slot = 'line2'; x = $marginX; y = ($lineTop + $lineH); w = $contentW; h = $lineH; fontPt = 9; bold = $false; align = 'left' }
      $elements += @{ slot = 'line3'; x = $marginX; y = ($lineTop + 2 * $lineH); w = $contentW; h = $lineH; fontPt = 9; bold = $false; align = 'left' }
      $elements += @{ slot = 'footer'; x = $marginX; y = $footerY; w = $contentW; h = $footerH; fontPt = 8; bold = $false; align = 'left' }
    }

    $phase = 'printer'
    $doc = New-Object System.Drawing.Printing.PrintDocument
    $doc.DocumentName = 'Label'
    if (-not $dryRun -and $outputFile -ne '' -and [string]::IsNullOrWhiteSpace($printerName)) {
      $installedNames = @()
      foreach ($entry in [System.Drawing.Printing.PrinterSettings]::InstalledPrinters) { $installedNames += [string]$entry }
      foreach ($candidate in @('Microsoft Print to PDF', 'Foxit PDF Printer', 'Adobe PDF', 'PDF-XChange')) {
        foreach ($installedName in $installedNames) {
          if ($installedName -ieq $candidate) { $printerName = $installedName; break }
        }
        if (-not [string]::IsNullOrWhiteSpace($printerName)) { break }
      }
      if ([string]::IsNullOrWhiteSpace($printerName)) {
        foreach ($installedName in $installedNames) {
          if ($installedName -match 'PDF') { $printerName = $installedName; break }
        }
      }
    }
    if (-not [string]::IsNullOrWhiteSpace($printerName)) {
      $doc.PrinterSettings.PrinterName = $printerName
    }
    if (-not $doc.PrinterSettings.IsValid -and -not $dryRun) {
      $available = @()
      foreach ($entry in [System.Drawing.Printing.PrinterSettings]::InstalledPrinters) { $available += [string]$entry }
      if ($available.Count -eq 0) { throw 'no printer is installed on this computer' }
      throw ('printer not available: ' + $printerName + '; installed printers: ' + ($available -join ' | '))
    }
    if (-not $dryRun -and $outputFile -ne '' -and -not ($printerName -match 'PDF' -or $printerName -match 'XPS')) {
      throw ('output file requested, but printer "' + $printerName + '" is not a PDF/XPS virtual printer, so the file would hold raw spool data')
    }

    $phase = 'page-setup'
    $paperW = [int][Math]::Round($pageW)
    $paperH = [int][Math]::Round($pageH)
    $paperMatched = $false
    $paperChosenName = 'Label'
    $paper = $null
    if ($doc.PrinterSettings.IsValid) {
      foreach ($candidate in $doc.PrinterSettings.PaperSizes) {
        if ([Math]::Abs([double]$candidate.Width - $paperW) -le 6 -and [Math]::Abs([double]$candidate.Height - $paperH) -le 6) {
          $paper = $candidate
          $paperMatched = $true
          $paperChosenName = [string]$candidate.PaperName
          break
        }
      }
    }
    if ($null -eq $paper) {
      $paper = New-Object System.Drawing.Printing.PaperSize('Label', $paperW, $paperH)
    }
    $doc.DefaultPageSettings.PaperSize = $paper
    $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
    $doc.DefaultPageSettings.Landscape = $false

    $phase = 'fonts'
    $installedFamilies = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($family in [System.Drawing.FontFamily]::Families) { [void]$installedFamilies.Add($family.Name) }
    $script:FamilyName = 'Arial'
    foreach ($candidate in @('Microsoft YaHei UI', 'Microsoft YaHei', 'DengXian', 'SimSun', 'Segoe UI', 'Arial')) {
      if ($installedFamilies.Contains($candidate)) { $script:FamilyName = $candidate; break }
    }

    $phase = 'measure'
    try {
      $script:MeasureGraphics = $doc.CreateMeasurementGraphics()
      $script:MeasureGraphics.PageUnit = [System.Drawing.GraphicsUnit]::Display
    }
    catch {
      $fallbackBitmap = New-Object System.Drawing.Bitmap(1, 1)
      $fallbackBitmap.SetResolution(100, 100)
      $script:MeasureGraphics = [System.Drawing.Graphics]::FromImage($fallbackBitmap)
      $script:MeasureGraphics.PageUnit = [System.Drawing.GraphicsUnit]::Display
    }

    $phase = 'draw'
    $state = @{ page = 0 }
    $textBrush = [System.Drawing.Brushes]::Black
    $formatLeft = New-Object System.Drawing.StringFormat
    $formatLeft.Alignment = [System.Drawing.StringAlignment]::Near
    $formatLeft.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
    $formatLeft.Trimming = [System.Drawing.StringTrimming]::None
    $formatCenter = New-Object System.Drawing.StringFormat
    $formatCenter.Alignment = [System.Drawing.StringAlignment]::Center
    $formatCenter.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
    $formatCenter.Trimming = [System.Drawing.StringTrimming]::None
    $formatRight = New-Object System.Drawing.StringFormat
    $formatRight.Alignment = [System.Drawing.StringAlignment]::Far
    $formatRight.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
    $formatRight.Trimming = [System.Drawing.StringTrimming]::None

    $doc.Add_BeginPrint({
        param($sender, $eventArgs)
        $state.page = 0
      })

    $doc.Add_PrintPage({
        param($sender, $eventArgs)
        $graphics = $eventArgs.Graphics
        $graphics.PageUnit = [System.Drawing.GraphicsUnit]::Display
        $script:MeasureGraphics = $graphics
        $pageNumber = [int]$state.page
        if ($pageNumber -ge $labels.Count) { $eventArgs.HasMorePages = $false; return }
        $label = $labels[$pageNumber]
        $bounds = $eventArgs.MarginBounds
        $originX = [double]$bounds.Left
        $originY = [double]$bounds.Top

        foreach ($element in $elements) {
          $rawValue = Get-Prop $label $element.slot ''
          $text = Convert-CellText $rawValue
          if ([string]::IsNullOrWhiteSpace($text)) { continue }
          $font = Get-Font $element.fontPt $element.bold
          $lineHeight = [double]$font.GetHeight($graphics)
          if ($lineHeight -lt 6) { $lineHeight = 6 }
          $maxLines = [int][Math]::Floor($element.h / $lineHeight)
          if ($maxLines -lt 1) { $maxLines = 1 }
          $wrapped = Get-WrappedLines -Text $text -Font $font -MaxWidth ([Math]::Max(4, $element.w)) -MaxLines $maxLines
          $format = $formatLeft
          $drawX = $originX + $element.x
          if ($element.align -eq 'center') { $format = $formatCenter; $drawX = $originX + $element.x + $element.w / 2 }
          if ($element.align -eq 'right') { $format = $formatRight; $drawX = $originX + $element.x + $element.w }
          for ($i = 0; $i -lt $wrapped.lines.Count; $i++) {
            $lineText = [string]$wrapped.lines[$i]
            if ($lineText -eq '') { continue }
            $graphics.DrawString($lineText, $font, $textBrush, [single]$drawX, [single]($originY + $element.y + $i * $lineHeight), $format)
          }
        }

        $state.page = $pageNumber + 1
        $eventArgs.HasMorePages = ($state.page -lt $labels.Count)
      })

    if ($null -ne $script:MeasureGraphics) {
      try { $script:MeasureGraphics.Dispose() } catch { }
      $script:MeasureGraphics = $null
    }

    $phase = 'print'
    $runMode = 'dry-run'
    if ($dryRun) {
      $runMode = 'dry-run'
    }
    elseif ($previewDir -ne '') {
      if (-not (Test-Path -LiteralPath $previewDir)) { [void][System.IO.Directory]::CreateDirectory($previewDir) }
      $doc.PrintController = New-Object System.Drawing.Printing.PreviewPrintController
      $doc.Print()
      $previewInfos = $doc.PrintController.GetPreviewPageInfo()
      $saved = 0
      foreach ($info in $previewInfos) {
        $saved++
        $target = Join-Path $previewDir ('label' + $saved + '.png')
        $info.Image.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
      }
      $runMode = 'preview'
      $previewPageCount = $saved
    }
    else {
      if ($outputFile -ne '') {
        $targetDir = [System.IO.Path]::GetDirectoryName($outputFile)
        if (-not [string]::IsNullOrWhiteSpace($targetDir)) { [void][System.IO.Directory]::CreateDirectory($targetDir) }
        $doc.PrinterSettings.PrintToFile = $true
        $doc.PrinterSettings.PrintFileName = $outputFile
      }
      $doc.Print()
      if ($outputFile -ne '') {
        for ($wait = 0; $wait -lt 150; $wait++) {
          if (Test-Path -LiteralPath $outputFile) { break }
          Start-Sleep -Milliseconds 100
        }
        if (-not (Test-Path -LiteralPath $outputFile)) { throw ('print-to-file produced no file: ' + $outputFile) }
        $fileInfo = Get-Item -LiteralPath $outputFile
        if ($fileInfo.Length -le 0) { throw ('print-to-file produced an empty file: ' + $outputFile) }
        $runMode = 'file'
      }
      else {
        $runMode = 'printed'
      }
    }

    $resultOutputFile = $outputFile
    if ($dryRun) { $resultOutputFile = '' }
    $data = @{
      ok          = $true
      mode        = $runMode
      printer     = $printerName
      labels      = $labels.Count
      widthMm     = $widthMm
      heightMm    = $heightMm
      paperName   = $paperChosenName
      paperMatched = $paperMatched
      outputFile  = $resultOutputFile
      elapsedMs   = [int]$stopwatch.ElapsedMilliseconds
    }
    if ($runMode -eq 'preview') { $data.previewPages = [int]$previewPageCount }
  }
}
catch {
  $data = @{
    ok        = $false
    error     = [string]$_.Exception.Message
    phase     = $phase
    elapsedMs = [int]$stopwatch.ElapsedMilliseconds
  }
}
finally {
  Write-Result $data
}
