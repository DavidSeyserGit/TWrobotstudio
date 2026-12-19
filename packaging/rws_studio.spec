# -*- mode: python ; coding: utf-8 -*-

from pathlib import Path
import sys

SPEC_DIR = Path(SPECPATH).resolve()
ROOT = SPEC_DIR.parent if SPEC_DIR.is_dir() else SPEC_DIR.parent.parent
if sys.platform == "darwin":
    EXTENSION = "irc5_vc.so"
elif sys.platform == "win32":
    EXTENSION = "irc5_vc.pyd"
else:
    EXTENSION = "irc5_vc.so"

extension_path = ROOT / "backend" / EXTENSION
binaries = [(str(extension_path), ".")] if extension_path.is_file() else []
datas = [
    (str(ROOT / "frontend"), "frontend"),
    (str(ROOT / "programs"), "programs"),
    (str(ROOT / "docs" / "BUNDLE.md"), "docs"),
    (str(ROOT / "scripts" / "windows_abb_guest_setup.ps1"), "scripts"),
]

a = Analysis(
    [str(ROOT / "rws_studio.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=["webview"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["irc5_vc"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="rws-studio",
    debug=False,
    strip=False,
    upx=False,
    console=False,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="rws-studio",
)

if sys.platform == "darwin":
    app = BUNDLE(
        coll,
        name="RWS Studio.app",
        icon=None,
        bundle_identifier="studio.rws.desktop",
        info_plist={
            "NSHighResolutionCapable": True,
            "CFBundleDisplayName": "RWS Studio",
            "CFBundleName": "RWS Studio",
            "CFBundleShortVersionString": "1.0.0",
            "NSAppTransportSecurity": {
                "NSAllowsLocalNetworking": True,
            },
        },
    )
