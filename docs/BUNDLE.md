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
# On macOS, pass --install to build and atomically update /Applications/RWS Studio.app:
.venv/bin/python scripts/build_bundle.py --install
```

On Windows, use `.venv\\Scripts\\python` instead of `.venv/bin/python`.

The script rebuilds `irc5_vc`, runs PyInstaller, and writes an archive under `dist/`:

- macOS: `RWSStudio-macos-<arch>.zip`, containing `RWS Studio.app`.
- Linux: `RWSStudio-linux-<arch>.tar.gz`.
- Windows: `RWSStudio-windows-<arch>.zip`.

Build each OS/architecture on its own host or use the **Portable bundle** GitHub Actions workflow (`.github/workflows/bundle.yml`), which builds `macos-arm64`, `macos-x86_64`, `windows-x86_64`, `linux-x86_64`, and `linux-arm64` automatically for free on public GitHub repositories and attaches all archives to a GitHub Release whenever a `v*` tag (for example `v1.0.0`) is pushed. Cross-compiling a PyInstaller/PyO3 application from one OS is not supported. CI artifacts are unsigned.

For a quick source launch without building an installer:

```bash
.venv/bin/python rws_studio.py
```

By default, RWS Studio opens in its own **native OS desktop window** (Apple `WKWebView` on macOS, Microsoft `WebView2` on Windows, `WebKitGTK`/Qt on Linux, with native Open/Save file dialogs) backed by a localhost server (`127.0.0.1:8080`). Closing the window shuts down the server cleanly. Set `RWS_STUDIO_BROWSER=1` to open in your default browser instead, `PORT=8080` to request a specific port, or `RWS_STUDIO_NO_BROWSER=1` for headless operation.

## Prepare each user's VMware image

1. Install a VMware product that provides `vmrun`: Fusion on macOS, Workstation/Player on Linux or Windows.
2. Create or obtain a legally licensed Windows 64-bit VM with the ABB RobotStudio/RobotWare version required by your robot. Enroll that guest with your existing domain license server using ABB's documented procedure.
   - **Domain license servers**: neither the student's macOS/Linux host nor the Windows guest typically needs full Active Directory domain join as long as the student is on campus Wi-Fi or university VPN so internal DNS resolves the license server FQDN (for example `lic.uni.edu`) and the license server port (`27000` FlexNet, `5093` Sentinel RMS UDP/TCP, or `443` HTTPS) is reachable from inside the Windows guest over VMware NAT.
3. Inside the Windows VM, install **VMware Tools** and run the bundled setup/diagnostic script in an elevated PowerShell prompt while an ABB Virtual Controller is running:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\windows_abb_guest_setup.ps1 -LicenseServer lic.uni.edu -ApplyPortProxy
   ```

   This verifies guest DNS/license-server reachability, confirms ABB RWS answers on `127.0.0.1:80` with an ABB Digest challenge (and isn't shadowed by Windows IIS), forwards `0.0.0.0:<port> -> 127.0.0.1:80` when ABB VC binds loopback only, and opens the Windows Defender Firewall inbound rule.
4. In RWS Studio choose **Connect to robot → VMware ABB VC**:
   - Select the `.vmx` file, enter your domain license server (`lic.uni.edu` or `27000@lic.uni.edu`), and leave RWS host at `127.0.0.1` (RWS Studio automatically queries VMware Tools via `vmrun getGuestIPAddress` when `127.0.0.1` is not port-forwarded) or enter the guest IP explicitly.
   - Click **Test setup** to run the 6-point preflight checklist (VMware `vmrun`, `.vmx` CPU architecture match, campus DNS/license-server reachability, guest IP discovery, genuine ABB RWS HTTP response, and RobotWare Digest login / non-`SYSFAIL` boot status).
   - Choose **Start VM**, then **Connect to controller** once RWS reports ready.

RWS Studio does not install ABB software or activate a license; license checkout happens inside the Windows ABB guest. Do not distribute the VM image unless your ABB agreement explicitly permits it.

### Apple Silicon and portability

The app itself has separate macOS Intel and Apple Silicon builds, **but VMware Fusion on Apple Silicon (`arm64`) Macs only boots ARM64 VMs (Windows 11 ARM64)** — an `x86_64` Windows `.vmx` template built on Intel/AMD Linux or Windows will not boot on M-series Macs (RWS Studio's **Test setup** flags this mismatch immediately). Before rolling out to Mac students with M1–M4 laptops, test whether your exact ABB RobotWare Virtual Controller and floating license client work under Windows 11 ARM64's x64 emulation; if ABB's license driver or VC requires native x86_64 Windows, use RWS Studio's built-in Rust **Virtual IRC5** offline or connect RWS Studio to a campus lab Windows VC host over VPN.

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
