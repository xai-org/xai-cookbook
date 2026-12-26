import subprocess
from pathlib import Path

from catalog import build


def test_broken_links_in_markdown_with_spaces_and_unicode(tmp_path: Path, monkeypatch):
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    monkeypatch.setattr(build, "ROOT", tmp_path)

    tracked = tmp_path / "getting started.md"
    tracked.write_text("[Missing](missing.md)", encoding="utf-8")
    subprocess.run(["git", "add", tracked.name], cwd=tmp_path, check=True)

    untracked = tmp_path / "日本語.md"
    untracked.write_text("[Missing](other.md)", encoding="utf-8")

    assert sorted(build.broken_links()) == [
        "getting started.md: missing.md",
        "日本語.md: other.md",
    ]
