"""Shared catalog types. All source line numbers are 1-based, block indices 0-based."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Document:
    id: str
    title: str
    kind: str
    path: Path
    blocks: list[dict] = field(default_factory=list)
    toc: list[dict] = field(default_factory=list)
    meta: dict = field(default_factory=dict)
    version: str = ""
    chars: int = 0
    search_text: list[str] = field(default_factory=list, repr=False)

    def finish(self) -> None:
        self.search_text = []
        digest = hashlib.sha256()
        self.chars = 0
        for idx, block in enumerate(self.blocks):
            data = block["text"].encode("utf8")
            digest.update(data + b"\0")
            block["i"] = idx
            block["hash"] = hashlib.blake2s(data, digest_size=8).hexdigest()
            block["start"] = self.chars
            self.chars += len(block["text"])
        self.version = digest.hexdigest()[:16]

    def info(self) -> dict:
        return dict(self.meta, id=self.id, title=self.title, kind=self.kind, count=len(self.blocks),
                    version=self.version, chars=self.chars, toc=self.toc)
