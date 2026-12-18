# Portable RWS Studio bundle

## What is distributed

The bundle contains the RWS Studio frontend, Flask backend, default RAPID programs, and the clean-room Rust IRC5 fallback controller. It does **not** contain ABB RobotStudio, RobotWare, an ABB license, or a Windows VM image. Those must be supplied and licensed separately.

The intended local setup is:

```text
RWS Studio (macOS/Linux/Windows)
  -> localhost-only Flask API
  -> VMware vmrun (headless)
  -> your licensed Windows ABB Virtual Controller
      -> your ABB license server
      -> RWS endpoint used by RWS Studio
```

The native Rust controller remains available through **Connect to Virtual IRC5** when VMware or an ABB image is unavailable. It is not ABB firmware and must not be described as firmware-exact.

## Build on one computer

Use Python 3.12 or a newer version supported by PyInstaller and PyO3, plus Rust/Cargo:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-build.txt
.venv/bin/python scripts/build_bundle.py
```

On Windows, use `.venv\\Scripts\\python` instead of `.venv/bin/python`.

The script rebuilds `irc5_vc`, runs PyInstaller, and writes an archive under `dist/`:

- macOS: `RWSStudio-macos-<arch>.zip`, containing `RWS Studio.app`.
- Linux: `RWSStudio-linux-<arch>.tar.gz`.
- Windows: `RWSStudio-windows-<arch>.zip`.

Build each OS/architecture on its own host or use the **Portable bundle** GitHub Actions workflow. Cross-compiling a PyInstaller/PyO3 application from one OS is not supported. CI uploads unsigned artifacts; it does not publish a release.

For a quick source launch without building an installer:

```bash
.venv/bin/python rws_studio.py
```

The launcher uses localhost and an available port by default. Set `PORT=8080` to request a specific port or `RWS_STUDIO_NO_BROWSER=1` to suppress browser opening.

## Prepare each user's VMware image

1. Install a VMware product that provides `vmrun`: Fusion on macOS, Workstation/Player on Linux or Windows.
2. Create or obtain a legally licensed Windows 64-bit VM with the ABB RobotStudio/RobotWare version required by your robot. Enroll that guest with your existing license server using ABB's documented procedure.
3. Configure VMware networking and any port forwarding so the host can reach the guest's RWS HTTP endpoint. Record the guest/host address and port; the default is `127.0.0.1:80`, which is only appropriate when port forwarding is configured.
4. Verify that the ABB VC starts and RWS responds before enabling automatic startup. VMware Tools is recommended for clean soft shutdowns.
5. In RWS Studio choose **Connect to robot → VMware ABB VC**. Select the `.vmx` file, optionally set the `vmrun` path, enter the RWS host/port, and choose **Start VM**. Once RWS is ready, choose **Connect to controller** and log in with the ABB controller credentials.

The license-server field in the dialog is local setup metadata only. RWS Studio does not install ABB software, activate a license, or prove that the guest is enrolled. Do not distribute the VM image unless your ABB agreement explicitly permits it.

### Apple Silicon and portability

The app itself has separate macOS Intel and Apple Silicon builds. ABB's official VC is a Windows component; a Windows ARM guest, an emulated Intel/AMD guest, and a particular ABB RobotWare release are not interchangeable. Validate the exact ABB version, guest architecture, VMware version, and license type with ABB before classroom deployment. If the official VC is unsupported on a host, use a supported Windows machine or the native fallback rather than claiming equivalent fidelity.

## Configuration and security

Settings are stored per user, not in the application bundle:

- macOS: `~/Library/Application Support/RWSStudio/vmware.json`
- Linux: `${XDG_CONFIG_HOME:-~/.config}/rws-studio/vmware.json`
- Windows: `%APPDATA%\\RWSStudio\\vmware.json`

The file contains no ABB/RWS password or license key and is written with owner-only permissions where supported. Environment overrides are available for managed deployments: `ABB_VM_VMX`, `ABB_VMRUN`, `ABB_VM_TYPE`, `ABB_VC_HOST`, `ABB_VC_PORT`, `ABB_LICENSE_SERVER`, `ABB_VM_AUTO_START`, `ABB_VM_STOP_ON_EXIT`, and `ABB_VM_START_TIMEOUT`.

VM configuration and start/stop routes accept loopback requests only. Keep the launcher on its default `127.0.0.1` binding; do not expose it with `HOST=0.0.0.0` on an untrusted network. VM stop-on-exit and start-on-launch are both opt-in.

Drafts and other writable data use a per-user data directory in frozen builds. Source checkouts retain the existing local `.drafts` behavior.

## Distribution checks still required

- Test the exact ABB RobotWare/VC and license-server enrollment in the Windows guest.
- Test VMware networking and RWS login on every supported host OS.
- Sign and notarize macOS builds, and sign Windows installers, before broad distribution. CI artifacts are unsigned and may be blocked by Gatekeeper or SmartScreen.
- The current frontend loads Monaco and three.js from jsDelivr; offline 3D/editor use requires vendoring those dependencies or allowing network access.
