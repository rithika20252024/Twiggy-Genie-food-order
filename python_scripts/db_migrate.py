import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import ensure_db

if not os.getenv("DATABASE_URL"):
    raise SystemExit("DATABASE_URL is required for the Python migration.")
ensure_db()
print("Twiggy Neon schema is ready.")
