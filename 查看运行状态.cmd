@echo off
cd /d "%~dp0"
for /f "delims=" %%u in ('node -e "try{const s=JSON.parse(require('fs').readFileSync('data/runtime.json','utf8'));if(!/^http://127.0.0.1:d+/$/.test(s.url))process.exit(1);console.log(s.url)}catch{process.exit(1)}"') do start "" "%%u"
