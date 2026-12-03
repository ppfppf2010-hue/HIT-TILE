# 히트타일 연락함 지킴이 설치: 작업 스케줄러에 "1분마다 inbox-watch.ps1"을 등록한다(창 없이, 7일 만료 없음).
# 대표님 PC에서 한 번만 실행. 끄기: schtasks /Delete /TN "HitTile InboxWatch" /F
$Script = Join-Path $PSScriptRoot 'inbox-watch.ps1'
# 12/03: powershell -WindowStyle Hidden 만으로는 창이 잠깐 떠서 전체화면 게임이 튕김(윈도우 터미널이 기본이면 아예 보임) → conhost --headless 로 창 자체를 안 만듦
$Action = "conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`""
schtasks /Create /TN "HitTile InboxWatch" /SC MINUTE /MO 1 /TR $Action /F
if ($LASTEXITCODE -eq 0) {
  Write-Host '설치 완료: 1분마다 연락함을 확인하고, [까망이에게] 새 요청이 있을 때만 까망이를, [작업담당에게] 새 요청은 작업 담당(inbox-worker.ps1)을 따로 실행합니다.'
  Write-Host ('기록 파일: ' + (Join-Path $env:LOCALAPPDATA 'hittile-inbox-watch.log'))
} else { Write-Host '설치 실패: 작업 스케줄러 등록이 안 됐습니다.' }
