"""Know Yourself: import official AI-chat exports into archive.db + memory.db.

Runs inside the user's runtime container (docker cp + docker exec), stdlib only.
Two stages: archive (normalize -> archive.db, searchable immediately) and
distill (chunk -> Extractor -> dedupe -> Curator -> deterministic gate -> memory.db).
"""

ARCHIVE_DB = "archive.db"
MEMORY_DB = "memory.db"
