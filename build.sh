#!/usr/bin/env bash
set -euo pipefail

echo "==> Building frontend bundle..."
(cd web && npm ci --no-audit --no-fund && npm run build)

echo "==> Embedding Windows icon & metadata..."
go run github.com/tc-hib/go-winres@latest make --arch amd64 --in winres/winres.json --out rsrc

echo "==> Compiling standalone Windows executable (SSpdfcraft.exe)..."
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w -H=windowsgui" -o SSpdfcraft.exe .

ls -lh SSpdfcraft.exe
echo "==> Done! Double-click SSpdfcraft.exe on Windows to launch."
