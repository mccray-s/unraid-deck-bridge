###2026.12.27
- Fix: Resolve an issue that could prevent plugin updates or removal.
- Fix: Improve container management compatibility with newer Docker Engine versions.

###2026.12.13a
- Fix: Clean up leftover removal hooks and prevent errors during plugin installation and updates.

###2026.12.13
- Add: Live GPU monitoring for supported NVIDIA, Intel and AMD devices.

###2026.12.10
- Add: Read-only WireGuard VPN monitoring.

###2026.12.07
- Fix: Stop Bridge's background checks from adding recurring emhttpd 404 entries to the system log.

###2026.11.16
- Add: Check for Unraid plugin updates, update plugins individually or in batches, and view progress, results, and logs for each plugin.
- Add: Browse the Unraid host in read-only mode and select files or directories to mount when creating Docker containers.

###2026.11.07
- Fix: Allow newer Unraid OS and API prerelease versions, including RC and Beta, during compatibility checks.

###2026.10.30a
- Fix: Complete plugin removal when API introspection is disabled.

###2026.10.30
- Fix: Allow newer Unraid OS and API releases above the minimum supported versions.
- Fix: Keep management capabilities available on newer hosts.

###2026.10.29a
- Change: Use one date-based release identity across the native plugin, Bridge, Core, diagnostics, and release artifacts.
- Fix: Activate upgrades from legacy Bridge 0.1.1 through the normal native plugin update without removing settings or task journals.
- Fix: Restart the previous runtime safely after a failed same-day revision upgrade.
- Fix: Preserve full native changelog history and reject inconsistent or overwritten release artifacts.

###2026.10.29
- Fix: Wait for stable API startup before activating Bridge.
- Change: Reload the API only when extension registration or the loaded adapter requires it.
- Add: Retain bounded lifecycle diagnostics across reboots.

###2026.10.28
- Initial Release: Native Unraid Deck Bridge plugin with the GraphQL adapter and Core runtime.
