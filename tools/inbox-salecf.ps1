# 히트타일 판매확정 · 출하지시서 실행기 (연락함 [까망이에게] 판매확정 / 출하지시서 요청, 12/03, 토큰 0)
# 연락함 지킴이(tools/inbox-watch.ps1)가 판매확정 요청을 찾으면 이 스크립트를 따로 띄우고 기다리지 않는다. 직접 실행할 일은 없다.
#   powershell -File tools/inbox-salecf.ps1 -Id 123 -ArgB64 (프로그램 인자 JSON 배열을 base64로) [-Kind 판매확정|출하지시서, 기본 판매확정]
# - -Kind 출하지시서: 도구\이카운트_출하지시서캡처.py (9333 무화면, 연락함 자료/출하지시서/ 에 올림). 종료코드 2 = 출하지시서 없음 → 오류가 아니라 [완료 #ID]로 답한다.
# - 도구\판매확정.py 를 Claude 없이 실행: 화면 없이 명세서 캡처 → 연락함에 올림 · 출하지시서 단계 · 결제 요청 초안 출력(전송 없음).
# - 화면잠금 · 까망이 잠금은 잡지 않는다(카톡 응대가 밀리지 않게). 지킴이가 작업 담당 잠금(hittile-inbox-worker.lock)을 만든 뒤 띄우고, 이 스크립트가 끝날 때 지운다.
# - 실행 상한 10분. 넘으면 python과 그 자식까지 멈춘다.
# - 성공(종료코드 0): [완료 #ID] + 표준출력 전체. 실패 · 시간 초과: [작업담당 오류 #ID] + 출력 끝부분.
# 기록: %LOCALAPPDATA%\hittile-inbox-watch.log (지킴이와 같은 파일, [판매확정] · [출하지시서] 붙여서)
param([string]$Id = '', [string]$ArgB64 = '', [string]$Kind = '판매확정')

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Repo  = 'ppfppf2010-hue/hittile-inbox'
# 연락함 PR 번호: 지금 열린 PR 중 head 브랜치가 inbox로 시작하는 가장 큰 번호. 못 찾으면 1.
$Pr = 1
try {
  $prs = (gh pr list -R $Repo --state open --json number,headRefName --limit 50 2>$null) -join "`n" | ConvertFrom-Json
  $cand = @($prs | Where-Object { $_.headRefName -like 'inbox*' } | Sort-Object number -Descending)
  if ($cand.Count -gt 0) { $Pr = [int]$cand[0].number }
} catch { }
$Log      = Join-Path $env:LOCALAPPDATA 'hittile-inbox-watch.log'
$WLock    = Join-Path $env:LOCALAPPDATA 'hittile-inbox-worker.lock'
$Tools    = Join-Path $env:USERPROFILE 'Desktop\히트타일업무자동화\도구'
$LimitMin = 10
$Kinds = @{ '판매확정' = '판매확정.py'; '출하지시서' = '이카운트_출하지시서캡처.py' }   # 명령 이름 → 도구 폴더의 프로그램
function Write-Log($m) {
  # 지킴이 · 까망이와 같은 기록 파일을 쓰므로 잠깐 겹치면 한 번 더 시도
  for ($i = 0; $i -lt 3; $i++) {
    try { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') [$Kind] $m" | Out-File -FilePath $Log -Append -Encoding utf8 -ErrorAction Stop; return } catch { Start-Sleep -Milliseconds 200 }
  }
}

$tmpO = Join-Path $env:TEMP "hittile-salecf-$PID.out.txt"
$tmpE = Join-Path $env:TEMP "hittile-salecf-$PID.err.txt"
$code = $null; $timedOut = $false; $out = ''; $slip = ''
$t0 = Get-Date
try {
  New-Item -ItemType File -Path $WLock -Force | Out-Null   # 잠금 시각을 지금으로(지킴이의 20분 판정 기준)
  if ($Id -notmatch '^\d+$') { throw "댓글 ID가 이상함: $Id" }
  if (-not $Kinds.ContainsKey($Kind)) { throw "모르는 명령: $Kind" }
  # PowerShell 5.1의 ConvertFrom-Json은 배열을 한 덩어리로 내보내므로 foreach로 풀어서 담는다
  $pyArgs = @()
  foreach ($a in ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ArgB64)) | ConvertFrom-Json)) { $pyArgs += [string]$a }
  if (-not $pyArgs.Count) { throw "$Kind 인자가 없음" }
  $slip = [string]$pyArgs[0]
  Write-Log "시작 #$Id $slip (상한 ${LimitMin}분)"
  $env:PYTHONIOENCODING = 'utf-8'
  $py = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $py) { throw 'python 명령을 찾지 못함(PATH 확인)' }
  # 따옴표로 감싸 넘긴다(거래처명 · 배송일에 띄어쓰기가 있어도 한 덩어리로)
  $argLine = (@((Join-Path $Tools $Kinds[$Kind])) + @($pyArgs) | ForEach-Object { '"' + ([string]$_ -replace '"', '') + '"' }) -join ' '
  $p = Start-Process -FilePath $py.Path -ArgumentList $argLine -WorkingDirectory $Tools -NoNewWindow -PassThru -RedirectStandardOutput $tmpO -RedirectStandardError $tmpE
  $null = $p.Handle   # 끝난 뒤 종료 코드를 읽으려면 미리 손잡이를 잡아 둔다
  if (-not $p.WaitForExit($LimitMin * 60 * 1000)) {
    $timedOut = $true
    & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null   # python과 그 자식까지 함께 멈춤
    Write-Log "${LimitMin}분 상한을 넘겨 강제로 멈춤"
  } else { $code = $p.ExitCode }
  $o = if (Test-Path $tmpO) { (Get-Content $tmpO -Raw -Encoding UTF8) } else { '' }
  $e = if (Test-Path $tmpE) { (Get-Content $tmpE -Raw -Encoding UTF8) } else { '' }
  $errTxt = (([string]$e -split "`r?`n") | Where-Object { $_ -and $_ -notmatch 'Deprecat|mss' }) -join "`n"
  $out = (([string]$o).TrimEnd() + "`n" + $errTxt).Trim()
} catch {
  $out = "실행 실패: $($_.Exception.Message)"; $code = -1
  Write-Log $out
} finally {
  Remove-Item $tmpO, $tmpE -Force -ErrorAction SilentlyContinue
  try {
    $sec = [int]((Get-Date) - $t0).TotalSeconds
    Write-Log "종료 #$Id $slip → 코드 $code, ${sec}초"
    if ($Id -match '^\d+$') {
      if ($out.Length -gt 60000) { $out = $out.Substring(0, 60000) + "`n…(길어서 자름)" }
      if (-not $timedOut -and $code -eq 2 -and $Kind -eq '출하지시서') {
        $body = "[완료 #$Id] 출하지시서 없음 — 판매 전표에서 아직 안 만들어짐 ($slip, ${sec}초, Claude 없이 프로그램 바로 실행)`n`n``````text`n$out`n``````"
      } elseif (-not $timedOut -and $code -eq 0) {
        $body = "[완료 #$Id] $Kind $slip (${sec}초, Claude 없이 프로그램 바로 실행 · 전송 없음)`n`n``````text`n$out`n``````"
      } else {
        $why = if ($timedOut) { "${LimitMin}분 상한을 넘겨 멈춤" } else { "코드 $code" }
        $tail = (($out -split "`r?`n") | Where-Object { $_ } | Select-Object -Last 15) -join "`n"
        $body = "[작업담당 오류 #$Id] $Kind $slip 실패 ($why, ${sec}초)`n`n``````text`n$tail`n``````"
      }
      # 출력에 따옴표 · 줄바꿈이 있어도 깨지지 않게 파일로 넘긴다(UTF-8, BOM 없음)
      $bf = Join-Path $env:TEMP "hittile-salecf-$Id.txt"
      [IO.File]::WriteAllText($bf, $body, (New-Object Text.UTF8Encoding $false))
      gh pr comment $Pr -R $Repo --body-file $bf | Out-Null
      if ($LASTEXITCODE -ne 0) { Write-Log "답 달기 실패 #$Id (gh 코드 $LASTEXITCODE)" }
      Remove-Item $bf -Force -ErrorAction SilentlyContinue
    }
  } catch { Write-Log "답 달기 중 오류: $($_.Exception.Message)" }
  Remove-Item $WLock -Force -ErrorAction SilentlyContinue
}
