# Запуск тестов бэкенда на Windows одной командой:
#   powershell -ExecutionPolicy Bypass -File scripts/run-tests.ps1
#
# Вся логика (поиск/скачивание mongod, подъём 127.0.0.1:27017, очистка тестовых
# БД, node --test) лежит в scripts/run-tests.js — тот же прогон нужен на ubuntu
# в GitHub Actions, поэтому PowerShell остаётся тонкой обёрткой.

param(
  # Необязательный файл полного лога: в консоль попадут только последние строки.
  [string]$Log = ''
)

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if ($Log) {
  node scripts/run-tests.js *> $Log
  $code = $LASTEXITCODE
  Get-Content $Log -Tail 20
  exit $code
}

node scripts/run-tests.js
exit $LASTEXITCODE
