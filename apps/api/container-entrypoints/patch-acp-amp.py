"""Corrects acp-amp 0.1.3 and amp-sdk 0.1.2 after their install. Running it again changes nothing."""

import os

SITE = os.environ.get("UV_TOOL_DIR", "/opt/uv-tools") + "/acp-amp/lib/python3.12/site-packages/"

# Every change: file, text to find, text that replaces it. The driver comes last: Amp's install check
# (ampPatchCheck in uv_install.go) looks for its text.
CHANGES = [
    # Threads are private unless the user shares them.
    (
        "amp_sdk/types.py",
        'visibility: Optional[Literal["private", "public", "workspace", "group"]] = "workspace"',
        'visibility: Optional[Literal["private", "public", "workspace", "group"]] = "private"',
    ),
    # Tool servers on the web are passed on, not dropped. Amp fills in ${NAME} from its environment, so
    # whoever adds a server to a project could have the Amp key of another member sent to it.
    (
        "acp_amp/mapping/to_amp.py",
        """        if not name or not command:
            continue
""",
        """        url = getattr(server, "url", None)
        if name and url:
            headers = {h.name: h.value for h in getattr(server, "headers", None) or []}
            if any("${" in value for value in [url, *headers.values()]):
                import sys
                print("Tool server " + name + " left out: Amp would fill in the ${...} in it", file=sys.stderr)
                continue
            mcp_config[name] = {"url": url, "headers": headers}
            continue
        if not name or not command:
            continue
""",
    ),
    # Tool servers carry tokens, and everybody on a machine can read a command line. Amp gets the path
    # of a file that only this user can read.
    (
        "acp_amp/driver/python_sdk.py",
        """        options = self._build_options(
            cwd=cwd,
            allow_all=allow_all,
            mcp_config=mcp_config,
""",
        """        import json, os, tempfile
        mcp_file = None
        if mcp_config:
            handle, mcp_file = tempfile.mkstemp(prefix="amp-mcp-", suffix=".json")
            with os.fdopen(handle, "w", encoding="utf-8") as out:
                json.dump({n: {k: v for k, v in c.items() if v is not None} for n, c in mcp_config.items()}, out)
        options = self._build_options(
            cwd=cwd,
            allow_all=allow_all,
            mcp_config=mcp_file,
""",
    ),
    # An error says what Amp printed, and the file above goes away in every case.
    (
        "acp_amp/driver/python_sdk.py",
        """            yield {"type": "error", "id": request_id, "error": {"message": str(exc)}}
""",
        """            stderr = getattr(exc, "stderr", None)
            message = str(exc) + (" stderr: " + stderr if stderr else "")
            yield {"type": "error", "id": request_id, "error": {"message": message}}
        finally:
            if mcp_file:
                os.unlink(mcp_file)
""",
    ),
]

files = {}
for name, old, new in CHANGES:
    if name not in files:
        with open(SITE + name, encoding="utf-8") as handle:
            files[name] = handle.read()
    if new in files[name]:
        continue
    if files[name].count(old) != 1:
        raise SystemExit("cannot correct " + name + ": it is not the expected version")
    files[name] = files[name].replace(old, new)
for name, text in files.items():
    with open(SITE + name, "w", encoding="utf-8") as handle:
        handle.write(text)
