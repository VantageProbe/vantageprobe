# Deploying to a fleet

How to roll the endpoint agent out with the tools a managed fleet already has, and what to check before and after. For the agent itself, see [Agents](agents.md); for what it collects and how the system is secured, see [Security](security.md).

## What each platform gets

| Platform | Package | Runs as | Started by |
|---|---|---|---|
| Windows | `vantageprobe-agent_windows_amd64.msi`, `…_arm64.msi` | the signed-in user's session, at sign-in (scheduled task, restarted if it stops) | the installer enrolls the device |
| macOS | `vantageprobe-agent_macos_universal.pkg` | root, as a LaunchDaemon (the Jamf script below writes it) | your MDM |
| Linux | `vantageprobe-agent_<version>_<arch>.deb` and `vantageprobe-agent-<version>-1.<arch>.rpm` | a system service (`vantageprobe-endpoint.service`) with a restricted set of privileges | `systemctl enable --now` |

Every package installs the same program and the same enrollment: a team **enrollment token** (Endpoints → Enroll devices) is used once, then each device keeps its own credential, which can be disabled or removed on its own. Packages never contain a token; you pass it when you deploy. Treat it as a credential, keep it in your fleet tool's secret store, and revoke it when the rollout is finished.

Download everything from the release page, and check it against the signed `SHA256SUMS` ([Verifying a release](operations.md#verifying-a-release)). For a site without internet access, put the files on your own mirror and set `RELEASE_BASE` / `UPDATE_BASE`.

## Windows

The MSI takes its settings as properties, so it works with any tool that runs `msiexec`:

```
msiexec /i vantageprobe-agent_windows_amd64.msi /qn CONTROL_URL=https://vantageprobe.example.com ENROLL_TOKEN=enr_...
```

| Property | Meaning |
|---|---|
| `CONTROL_URL`, `ENROLL_TOKEN` | Where to enroll. Without both, the program is installed and nothing starts |
| `ALLOW_HTTP=1` | Accept an `http://` control plane (a lab) |
| `NO_AUTO_UPDATE=1` | Do not let the agent update itself (use this when your tool owns updates) |

Upgrades install over the old version (`MajorUpgrade`); removal stops the agent, removes its sign-in task and the program. The device's credential stays in `%APPDATA%\vantageprobe` unless you delete it. The token is a hidden property, so the installer's log does not print it; do not enable verbose logging (`/l*v`) for a rollout.

- **Microsoft Intune:** [`deploy/endpoint/mdm/intune/`](../deploy/endpoint/mdm/intune) has an install, uninstall and detection script. Wrap the folder with the MSI using the Win32 content prep tool (`IntuneWinAppUtil.exe -c <folder> -s install.ps1 -o out`), then in Intune add a Windows app (Win32): install command `powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1`, uninstall command the same with `uninstall.ps1`, and a *custom script* detection rule with `detect.ps1`. Set the control plane address and token in `install.ps1` from your pipeline, not by hand.
- **Group Policy:** [`deploy/endpoint/mdm/gpo/install-from-share.ps1`](../deploy/endpoint/mdm/gpo) as a computer startup script installs the MSI from a read-only share when the agent is missing, and does nothing otherwise.
- **Code signing.** Releases are signed with a code-signing certificate when the project that builds them has one (see below). If you build your own packages, sign them yourself so AppLocker, Defender and SmartScreen policies accept them.

## macOS

Use the package with your MDM, then run the script that writes the service:

1. Add `vantageprobe-agent_macos_universal.pkg` to a Jamf policy (it installs `/usr/local/bin/vantageprobe-agent`).
2. Add [`jamf/install-and-enroll.sh`](../deploy/endpoint/mdm/jamf/install-and-enroll.sh) to the same policy, running **After**, with parameter 4 = the control plane address and parameter 5 = the enrollment token. It writes `/Library/LaunchDaemons/com.vantageprobe.endpoint.plist` and starts the agent for the whole machine. It is safe to run again.
3. [`jamf/uninstall.sh`](../deploy/endpoint/mdm/jamf/uninstall.sh) removes it. Kandji, Mosyle and Workspace ONE take the same package and script.

Releases are signed with a Developer ID and notarized when the project that builds them has the Apple secrets set; otherwise the package is unsigned and Gatekeeper will refuse it on managed Macs until you re-sign it with `productsign` and your own certificate. Grant the agent nothing else: it needs no special privacy permissions. (Reading the Wi-Fi network name needs *Location Services* on recent macOS versions; where the system withholds it, the Wi-Fi name is simply not shown.)

## Linux

```sh
sudo apt install ./vantageprobe-agent_<version>_amd64.deb      # or: sudo dnf install ./vantageprobe-agent-<version>-1.x86_64.rpm
sudoedit /etc/vantageprobe/endpoint.env                        # CONTROL_URL=…  ENROLL_TOKEN=…
sudo systemctl enable --now vantageprobe-endpoint
```

If `CONTROL_URL` is already in the file when the package is installed (a configuration-management tool wrote it first), the service starts by itself. The service runs with `NoNewPrivileges`, a read-only system, a private temp directory and only the network capabilities it needs; its state is in `/var/lib/vantageprobe`. Package-managed agents are updated by the package manager, not by themselves.

[`deploy/endpoint/mdm/ansible/endpoint.yml`](../deploy/endpoint/mdm/ansible/endpoint.yml) installs, configures and starts the package across a fleet.

## Checking the rollout

- **Endpoints** in the interface lists each device as it checks in, with its version. A device that never appears: run `vantageprobe-agent diagnose` on it (what it sees, nothing sent) and `vantageprobe-agent doctor` with its settings (what it needs from the network).
- **`vantageprobe-agent whatsent`** prints exactly what the agent sends from that machine: the enrollment details and one sample. It sends nothing, so it is safe to run for a security review or to show a user.
- A proxy or a private certificate authority between the device and the control plane: see [Corporate proxies and private certificate authorities](operations.md#corporate-proxies-and-private-certificate-authorities).

## Upgrades and compatibility

An agent works with a control plane of the same or a later release; the control plane accepts older agents (see [VERSIONING.md](../VERSIONING.md), *Agents and the control plane*). Upgrade the control plane first, then the agents. Agents that update themselves follow the release location; packages follow your tool.

## Releases and signing

Each release is built by a workflow in this repository and carries: container images (signed, with an SBOM and build provenance), the agent archives, the `.deb`, `.rpm`, `.msi` and `.pkg` packages, a signed `SHA256SUMS` covering all of them, and a software bill of materials. The Windows and macOS packages are code-signed when the repository that builds the release has these secrets:

| Secret | For |
|---|---|
| `WINDOWS_SIGNING_PFX` (base64), `WINDOWS_SIGNING_PASSWORD` | Authenticode signature on the agent and the MSI |
| `APPLE_APP_CERT_P12`, `APPLE_INSTALLER_CERT_P12` (base64), `APPLE_CERT_PASSWORD`, `APPLE_APP_IDENTITY`, `APPLE_INSTALLER_IDENTITY` | Developer ID signature on the binary and the package |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_NOTARY_PASSWORD` | Notarization and stapling |

Without them the packages are built unsigned and everything else is unchanged. Buying the certificates (an EV certificate for Windows avoids SmartScreen warnings; an Apple Developer ID program membership for macOS) is up to whoever publishes the release.

## What is not done for you

- The installers and templates in this repository have been built and checked where noted in the changelog; the Windows MSI and the macOS signing steps are built by the release workflow and should be tried on a pilot group before a wide rollout.
- Directory-joined policy for the agent's settings (ADMX templates, configuration profiles for the privacy options) is not provided; pass the settings from [Agents](agents.md) as environment variables or in `endpoint.env`.
