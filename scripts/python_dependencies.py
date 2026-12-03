"""List direct imports of sibling host modules for packaging and architecture checks."""
import ast
import json
from pathlib import Path
import sys


def local_imports(path, candidates):
    targets = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"), filename=str(path))):
        if isinstance(node, ast.Import):
            names = [item.name for item in node.names]
        elif isinstance(node, ast.ImportFrom):
            names = [node.module] if node.module else [item.name for item in node.names]
        else:
            continue
        for name in names:
            target = path.with_name(name.split(".")[0] + ".py")
            if target in candidates:
                targets.add(target.as_posix())
    return sorted(targets)


if __name__ == "__main__":
    files = {Path(name) for name in json.load(sys.stdin)}
    print(json.dumps({p.as_posix(): local_imports(p, files) for p in sorted(files)}))
