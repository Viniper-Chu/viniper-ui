"""Relay a complete local report without putting its contents in a bridge frame."""
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.responses import FileResponse, Response


class LocalDiagnosticReport(Response):
    def __init__(self, port):
        super().__init__(media_type="application/json")
        self.port = port

    async def __call__(self, scope, receive, send):
        root = self.port.runtime_data_root
        root.mkdir(parents=True, exist_ok=True)
        # Hold ownership through both generation and the entire file response.
        # FileResponse closes its reader before TemporaryDirectory cleans up.
        with TemporaryDirectory(prefix="diagnostics-", dir=root) as directory:
            folder = Path(directory)
            await self.port.control("diagnostics.export", report_directory=folder.name)
            response = FileResponse(folder / "report.json", media_type="application/json",
                                    filename="Viniper-diagnostics.json", headers={"Cache-Control": "no-store"})
            await response(scope, receive, send)
