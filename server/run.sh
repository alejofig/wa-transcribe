#!/usr/bin/env bash
# Starts the local transcription server.
set -euo pipefail
cd "$(dirname "$0")"
source .venv/bin/activate
exec python server.py
